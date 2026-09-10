/**
 * The knowledge base proper: entries filed by type / subtype / topic, versioned
 * by supersession, searchable by metadata and by meaning, with the curation
 * operations the consolidation workflow needs — resolve one claim over
 * another, merge duplicates, or record an unsettled conflict as one flagged
 * entry. Everything durable lives in the store; this class only knows the
 * schema and the rules.
 */
import { randomUUID } from 'node:crypto';

import type {
  ConflictCandidates,
  ConflictGroup,
  KnowledgeConfidence,
  KnowledgeEntry,
  KnowledgeEntryChanges,
  KnowledgeQuery,
  KnowledgeStatus,
  KnowledgeStore,
  KnowledgeTopic,
  NearDuplicate,
  NewKnowledgeEntry,
  StoreObject,
  StorePropertyDef,
} from './types.js';

export const KNOWLEDGE_OBJECT_TYPE = 'KnowledgeEntry';
export const KNOWLEDGE_EMBEDDING = 'KnowledgeEntry_search';
export const SUPERSEDES_RELATION = 'SUPERSEDES';
export const CONFLICTS_WITH_RELATION = 'CONFLICTS_WITH';
/** Grizabella's own default; changing it later invalidates every stored vector. */
export const DEFAULT_EMBEDDING_MODEL = 'huggingface/mixedbread-ai/mxbai-embed-large-v1';

const CONFIDENCES: KnowledgeConfidence[] = ['verified', 'likely', 'unverified'];
const LIVE: KnowledgeStatus[] = ['active', 'conflict'];
const DEFAULT_QUERY_LIMIT = 8;
const MAX_QUERY_LIMIT = 50;
/** Live entries scanned for cross-topic near-duplicates in one consolidation survey. */
const MAX_DUPLICATE_SCAN = 150;
const NEAR_DUPLICATE_NEIGHBOURS = 3;
/**
 * Grizabella's vector table holds only the embedding, not the object's
 * properties, so a similarity search cannot be filtered server-side: fetch
 * more than needed and filter here.
 */
const SIMILARITY_OVERFETCH = 4;
const SIMILARITY_OVERFETCH_FLOOR = 20;
/** What a superseded version embeds, so history stops competing with current claims. */
const SUPERSEDED_SEARCH_TEXT = '[superseded]';

export interface KnowledgeBaseOptions {
  embeddingModel?: string;
}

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
  /** Set once the store's similarity search failed; text queries then use word overlap. */
  private similarityUnavailable = false;

  constructor(
    private readonly store: KnowledgeStore,
    private readonly options: KnowledgeBaseOptions = {},
  ) {}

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
    if (types.includes(KNOWLEDGE_OBJECT_TYPE)) return;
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
        text('project'),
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

  /**
   * Entries matching the metadata (exact, case-insensitive) and, when `text`
   * is given, ranked by meaning. Superseded entries stay out unless asked for.
   */
  async query(query: KnowledgeQuery): Promise<KnowledgeEntry[]> {
    await this.ensureSchema();
    const limit = clampLimit(query.limit);
    const filter = metadataFilter(query);
    const statuses: KnowledgeStatus[] = query.includeSuperseded ? ['active', 'conflict', 'superseded'] : LIVE;

    if (query.text?.trim()) {
      const text = query.text.trim();
      if (!this.similarityUnavailable) {
        try {
          const candidates = await this.store.findSimilar(
            KNOWLEDGE_EMBEDDING,
            text,
            Math.min(limit * SIMILARITY_OVERFETCH + SIMILARITY_OVERFETCH_FLOOR, MAX_QUERY_LIMIT * SIMILARITY_OVERFETCH),
          );
          return candidates
            .map(fromObject)
            .filter((e) => matches(e, filter) && statuses.includes(e.status))
            .slice(0, limit);
        } catch (err) {
          // A store without a working similarity search (an older engine, a
          // missing embedding model) still holds the entries: fall back to
          // word overlap so a question is never answered with nothing.
          this.similarityUnavailable = true;
          console.warn(
            `[knowledge-base] semantic search unavailable, falling back to keyword matching: ` +
            `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const objects = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter);
      return objects
        .map(fromObject)
        .filter((e) => statuses.includes(e.status))
        .map((e) => ({ e, score: wordOverlap(text, `${e.title}\n${e.content}`) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || byRecency(a.e, b.e))
        .slice(0, limit)
        .map(({ e }) => e);
    }

    const objects = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter);
    return objects
      .map(fromObject)
      .filter((e) => statuses.includes(e.status))
      .sort(byRecency)
      .slice(0, limit);
  }

  /** The live (type, subtype, topic) index — what is on file, at a glance. */
  async topics(scope: { type?: string; subtype?: string } = {}): Promise<KnowledgeTopic[]> {
    await this.ensureSchema();
    const filter = metadataFilter(scope);
    const live = (await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter))
      .map(fromObject)
      .filter((e) => LIVE.includes(e.status));
    const index = new Map<string, KnowledgeTopic>();
    for (const e of live) {
      const key = `${e.type}/${e.subtype}/${e.topic}`;
      const t = index.get(key) ?? { type: e.type, subtype: e.subtype, topic: e.topic, count: 0, conflicts: 0, updatedAt: '' };
      t.count += 1;
      if (e.status === 'conflict') t.conflicts += 1;
      if (e.updatedAt > t.updatedAt) t.updatedAt = e.updatedAt;
      index.set(key, t);
    }
    return [...index.values()].sort((a, b) =>
      a.type.localeCompare(b.type) || a.subtype.localeCompare(b.subtype) || a.topic.localeCompare(b.topic),
    );
  }

  /** Every unsettled conflict entry, oldest first — the list the user owes a decision on. */
  async pendingConflicts(): Promise<KnowledgeEntry[]> {
    await this.ensureSchema();
    const objects = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, { status: 'conflict' });
    return objects.map(fromObject).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  // ---- writing -------------------------------------------------------------

  async add(input: NewKnowledgeEntry): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const now = nowIso();
    const entry: KnowledgeEntry = {
      id: randomUUID(),
      type: normaliseKey(input.type, 'type'),
      subtype: normaliseKey(input.subtype, 'subtype'),
      topic: normaliseKey(input.topic, 'topic'),
      title: requireText(input.title, 'title'),
      content: requireText(input.content, 'content'),
      evidence: optionalText(input.evidence),
      confidence: normaliseConfidence(input.confidence),
      status: 'active',
      tags: normaliseTags(input.tags),
      origin: optionalText(input.origin),
      project: optionalText(input.project),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.upsertObject(toObject(entry));
    return entry;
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
    return retired;
  }

  // ---- curation -------------------------------------------------------------

  /**
   * Where consolidation should look: every type/subtype/topic with more than
   * one live entry, plus pairs of live entries that read alike although filed
   * under different topics (the same fact recorded twice under two names).
   */
  async findConflictCandidates(scope: { type?: string; subtype?: string; topic?: string } = {}): Promise<ConflictCandidates> {
    await this.ensureSchema();
    const filter = metadataFilter(scope);
    const live = (await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter))
      .map(fromObject)
      .filter((e) => LIVE.includes(e.status))
      .sort(byRecency);

    const grouped = new Map<string, ConflictGroup>();
    for (const e of live) {
      const key = `${e.type}/${e.subtype}/${e.topic}`;
      const g = grouped.get(key) ?? { type: e.type, subtype: e.subtype, topic: e.topic, entries: [] };
      g.entries.push(e);
      grouped.set(key, g);
    }
    const groups = [...grouped.values()].filter((g) => g.entries.length > 1);

    const byId = new Map(live.map((e) => [e.id, e]));
    const seenPairs = new Set<string>();
    const nearDuplicates: NearDuplicate[] = [];
    for (const e of live.slice(0, MAX_DUPLICATE_SCAN)) {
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
        if (other.type === e.type && other.subtype === e.subtype && other.topic === e.topic) continue; // already a group
        const pair = [e.id, other.id].sort().join('|');
        if (seenPairs.has(pair)) continue;
        seenPairs.add(pair);
        nearDuplicates.push({ a: e, b: other });
      }
    }
    return { groups, nearDuplicates, examined: live.length };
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
      project: sources.find((s) => s.project)?.project,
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
      project: sources.find((s) => s.project)?.project,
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

  private async loadAll(ids: string[]): Promise<KnowledgeEntry[]> {
    const unique = [...new Set(ids)];
    if (unique.length < 2) throw new Error('At least two distinct entry ids are needed.');
    const entries: KnowledgeEntry[] = [];
    for (const id of unique) {
      const e = await this.get(id);
      if (!e) throw new Error(`No knowledge entry with id ${id}.`);
      if (e.status === 'superseded') throw new Error(`Entry ${id} is already superseded.`);
      entries.push(e);
    }
    return entries;
  }

  private async supersede(old: KnowledgeEntry, byId: string, reason: string): Promise<void> {
    const retired: KnowledgeEntry = {
      ...old,
      status: 'superseded',
      supersededBy: byId,
      updatedAt: nowIso(),
    };
    await this.store.upsertObject(toObject(retired));
    await this.store.addRelation({
      id: randomUUID(),
      relation_type_name: SUPERSEDES_RELATION,
      source_object_instance_id: byId,
      target_object_instance_id: old.id,
      properties: { reason },
    });
  }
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
      search_text: entry.status === 'superseded' ? SUPERSEDED_SEARCH_TEXT : `${entry.title}\n${entry.content}`,
      evidence: entry.evidence ?? null,
      confidence: entry.confidence,
      status: entry.status,
      conflict_note: entry.conflictNote ?? null,
      tags: entry.tags.length ? entry.tags.join(',') : null,
      origin: entry.origin ?? null,
      project: entry.project ?? null,
      version: entry.version,
      superseded_by: entry.supersededBy ?? null,
      note: entry.note ?? null,
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
    },
  };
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
    project: s('project'),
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

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit) || limit < 1) return DEFAULT_QUERY_LIMIT;
  return Math.min(Math.floor(limit), MAX_QUERY_LIMIT);
}

function metadataFilter(scope: { type?: string; subtype?: string; topic?: string }): Record<string, string> {
  const filter: Record<string, string> = {};
  if (scope.type?.trim()) filter.type = normaliseKey(scope.type, 'type');
  if (scope.subtype?.trim()) filter.subtype = normaliseKey(scope.subtype, 'subtype');
  if (scope.topic?.trim()) filter.topic = normaliseKey(scope.topic, 'topic');
  return filter;
}

function matches(entry: KnowledgeEntry, filter: Record<string, string>): boolean {
  return Object.entries(filter).every(([k, v]) => (entry as unknown as Record<string, unknown>)[k] === v);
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

function byRecency(a: KnowledgeEntry, b: KnowledgeEntry): number {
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
