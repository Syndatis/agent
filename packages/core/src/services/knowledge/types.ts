/**
 * The shared knowledge base: what agents have established about libraries,
 * tools, APIs and projects, filed by `type / topic` and kept in a
 * Grizabella store (relational + vector + graph). These are the domain shapes;
 * the store contract at the bottom is the slice of Grizabella the base needs,
 * so tests can stand in an in-memory store for the real MCP server.
 */

import type { KnowledgeScope } from '../workspace/types.js';

export type { KnowledgeScope };

/** How well the claim was checked when it was written. */
export type KnowledgeConfidence = 'verified' | 'likely' | 'unverified';

/**
 * - `active`: the current claim on its subject.
 * - `superseded`: replaced by a newer version, a merge, or a resolution; kept
 *   for history and never returned by default.
 * - `conflict`: a consolidated entry that carries two positions nobody could
 *   settle from evidence. Returned by queries, flagged, and listed for the
 *   user until someone resolves it.
 */
export type KnowledgeStatus = 'active' | 'superseded' | 'conflict';

export interface KnowledgeEntry {
  id: string;
  /**
   * Where the claim is valid, and therefore who can read it.
   *
   * - `global`: true anywhere. Note that knowledge ABOUT a particular public
   *   project is global — how llama.cpp's allocator works is true for anyone
   *   reading that code.
   * - `project`: true only inside one of the user's projects (`scopeId` is
   *   its project id) — its conventions, its private decisions.
   * - `task`: the working knowledge of one task (`scopeId` is its task id) —
   *   a PR, a feature, a research question spanning several sessions.
   */
  scope: KnowledgeScope;
  /** The project id or task id the scope names; absent for global. */
  scopeId?: string;
  /**
   * What kind of entry: for what agents write, one of `KNOWLEDGE_TYPES`
   * (`library`, `tool`, `api`, `hardware`, `convention`, `project`,
   * `dataset`, `record`); `activity-log` and `guideline` are written by their
   * own tools.
   */
  type: string;
  /**
   * No longer chosen by agents: `general` for what they write (older entries
   * carry theirs as a `subtype:<x>` tag). The activity log keeps its project
   * id here and a guideline its area.
   */
  subtype: string;
  /** The subject itself: `ggml`, `d3`, `cmake`… */
  topic: string;
  title: string;
  /** The claim, in full: what is true, for which version, with what caveats. */
  content: string;
  /** How it was established: sources, files, commands, observations. */
  evidence?: string;
  confidence: KnowledgeConfidence;
  status: KnowledgeStatus;
  /** For a `conflict` entry: what the two positions are and what would settle it. */
  conflictNote?: string;
  tags: string[];
  /** Who wrote it — a persona id, `chat`, or a workflow name. */
  origin?: string;
  /**
   * The directory the knowledge was learned in, when there was one. Provenance
   * only — a directory is NOT a project, and knowledge learned in one may be
   * global (see {@link KnowledgeEntry.scope}).
   */
  workingDirectory?: string;
  version: number;
  /** For a superseded entry: the id of what replaced it, if anything did. */
  supersededBy?: string;
  /** Free-form note, e.g. why an entry was retired. */
  note?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * How close the entry is to the question it answered (0–1), when it came
   * from a free-text query: 1 − distance / the embedding's scale, so roughly
   * the cosine similarity. Absent otherwise.
   */
  relevance?: number;
}

export interface NewKnowledgeEntry {
  /** Defaults to `global`: most of what agents verify is true anywhere. */
  scope?: KnowledgeScope;
  /** Required for `project` / `task` scope; ignored for global. */
  scopeId?: string;
  type: string;
  /** Defaults to `general`. */
  subtype?: string;
  topic: string;
  title: string;
  content: string;
  evidence?: string;
  confidence?: KnowledgeConfidence;
  tags?: string[];
  origin?: string;
  workingDirectory?: string;
  /** Free-form note, e.g. how the entry differs from a near-identical one on file. */
  note?: string;
}

/** An entry on file close to one being written, in the units `kb_query` reports. */
export interface RelatedEntry {
  id: string;
  title: string;
  /** `<type>/<topic>` */
  path: string;
  /** The entry's type: a `record` near a new entry is named, never grounds for refusing it. */
  type: string;
  relevance: number;
}

/** What an agent's write is checked against; see `KnowledgeBase.addChecked`. */
export interface AgentWriteOptions {
  /** The writer's own scopes: the duplicate probe and topic suggestions see only what it can read. */
  visibleTo?: ScopeVisibility;
  /**
   * Overriding a duplicate refusal: the entries the writer was told about,
   * and how the new claim differs from them. Recorded on the new entry.
   */
  distinctFrom?: { ids: string[]; difference?: string };
}

export type AgentAddResult =
  | {
    added: true;
    entry: KnowledgeEntry;
    /** Live entries the writer can see that read alike (relevance 0.85 and up). */
    related: RelatedEntry[];
    /** Advice the write was accepted with: a mapped type, a record, a near-miss topic. */
    hints: string[];
  }
  | {
    added: false;
    /** The entry on file that already says this. */
    duplicateOf: RelatedEntry;
    reason: string;
  };

export interface KnowledgeEntryChanges {
  /** Re-file the entry into another scope; `scopeId` comes with it. */
  scope?: KnowledgeScope;
  scopeId?: string;
  title?: string;
  content?: string;
  evidence?: string;
  confidence?: KnowledgeConfidence;
  tags?: string[];
  type?: string;
  subtype?: string;
  topic?: string;
}

/**
 * The scopes a reader may see: global always, plus its own project's and its
 * own task's. Absent means global only — a caller outside any session.
 */
export interface ScopeVisibility {
  projectId?: string;
  taskId?: string;
}

export interface KnowledgeHistoryOptions {
  /** Entry reads, including hidden, missing and conflict endpoints; clamped to 1–128. */
  maxNodes?: number;
  visibleTo?: ScopeVisibility;
}

export type KnowledgeHistoryNode = Pick<KnowledgeEntry,
  'id' | 'version' | 'status' | 'updatedAt' | 'type' | 'topic' | 'title'> & { path: string };

export interface KnowledgeHistoryEdge {
  /** The stored relation row's id and type, with its original direction. */
  id: string;
  from: string;
  to: string;
  relation: string;
  properties: StoreRelation['properties'];
}

export interface KnowledgeHistory {
  id: string;
  note: 'provenance, not valid-time history';
  /** Breadth-first discovery order; conflict endpoints are links only. */
  nodes: KnowledgeHistoryNode[];
  edges: KnowledgeHistoryEdge[];
  /** Directed SUPERSEDES back edges; ordinary merge convergence is not a cycle. */
  cycles: KnowledgeHistoryEdge[];
  hidden: number;
  missing: number;
  counts: { examined: number; expanded: number; relations: number; nodes: number; edges: number };
  maxNodes: number;
  truncated: boolean;
}

export interface KnowledgeQuery {
  /** Narrow to one scope; by default every scope the reader can see. */
  scope?: KnowledgeScope;
  /** Narrow to one particular project or task, by its id. */
  scopeId?: string;
  /** The reader's project and task. Omitted: global entries only. */
  visibleTo?: ScopeVisibility;
  /**
   * See every scope, whoever it belongs to. For the USER's own view of their
   * base — they own all of it — never for an agent, whose whole point is that
   * one project's knowledge does not reach another's session.
   */
  includeAllScopes?: boolean;
  type?: string;
  subtype?: string;
  topic?: string;
  /** Free text: a question or a description; matched semantically. */
  text?: string;
  /**
   * With `text`: leave out entries less relevant than this (0–1, see
   * `KnowledgeEntry.relevance`), searching wider until enough relevant ones
   * the reader may see are found. An agent's question sets it; without it the
   * nearest entries come back however far they are.
   */
  minRelevance?: number;
  /** Only the reader's own project and task, not global knowledge. */
  ownOnly?: boolean;
  /**
   * Without a `type`: return records along with the claims (the activity log
   * and guidelines stay out). For a delegation's knowledge briefing, which
   * ranks both in one search.
   */
  includeRecords?: boolean;
  /** Only entries created at or after this ISO time. Applied before `limit`. */
  createdFrom?: string;
  /** Only entries created at or before this ISO time. Applied before `limit`. */
  createdTo?: string;
  /** Only entries carrying this exact tag (`session:<id>`). Applied before `limit`. */
  tag?: string;
  limit?: number;
  includeSuperseded?: boolean;
}

export interface KnowledgeTopic {
  type: string;
  subtype: string;
  topic: string;
  /** Live entries (active + conflict). */
  count: number;
  /** Of those, the ones filed under the reader's own project or task. */
  own?: number;
  conflicts: number;
  updatedAt: string;
}

/** How many live entries each scope holds; the shape of the base at a glance. */
export interface ScopeSummary {
  scope: KnowledgeScope;
  /** Absent for global. */
  scopeId?: string;
  entries: number;
  conflicts: number;
  /** Most recent write in this scope. */
  updatedAt: string;
}

/** Live entries filed under one type/subtype/topic — the unit of consolidation. */
export interface ConflictGroup {
  type: string;
  subtype: string;
  topic: string;
  entries: KnowledgeEntry[];
}

/** Two live entries whose content reads alike although they are filed apart. */
export interface NearDuplicate {
  a: KnowledgeEntry;
  b: KnowledgeEntry;
}

export interface ConflictCandidates {
  groups: ConflictGroup[];
  nearDuplicates: NearDuplicate[];
  /** How many live entries were examined. */
  examined: number;
  /** Groups found but not returned (the most recently written come first). */
  omittedGroups?: number;
}

/**
 * Where an entry is filed, without its text: what consolidation needs to know
 * about every live entry (see `KnowledgeBase.liveMetadata`).
 */
export interface EntryMetadata {
  id: string;
  type: string;
  subtype: string;
  topic: string;
  scope: KnowledgeScope;
  scopeId?: string;
  status: KnowledgeStatus;
  updatedAt: string;
}

// ---- the store contract (the slice of Grizabella the base uses) ----------

export type StorePropertyType = 'TEXT' | 'INTEGER' | 'FLOAT' | 'BOOLEAN' | 'DATETIME' | 'JSON' | 'UUID';

export interface StorePropertyDef {
  name: string;
  data_type: StorePropertyType;
  is_nullable?: boolean;
  is_indexed?: boolean;
  is_unique?: boolean;
  description?: string;
}

export interface StoreObjectTypeDef {
  name: string;
  description?: string;
  properties: StorePropertyDef[];
}

export interface StoreRelationTypeDef {
  name: string;
  description?: string;
  source_object_type_names: string[];
  target_object_type_names: string[];
  properties: StorePropertyDef[];
}

export interface StoreEmbeddingDef {
  name: string;
  object_type_name: string;
  source_property_name: string;
  embedding_model: string;
  description?: string;
}

export interface StoreObject {
  id: string;
  object_type_name: string;
  weight?: number;
  upsert_date?: string;
  properties: Record<string, unknown>;
}

export interface StoreRelation {
  id: string;
  relation_type_name: string;
  source_object_instance_id: string;
  target_object_instance_id: string;
  weight?: number;
  properties: Record<string, unknown>;
}

export interface RelationQuery {
  relationType?: string;
  /** Exactly one of `sourceId` / `targetId` names the object whose relations are wanted. */
  sourceId?: string;
  targetId?: string;
  /** The object type of that object (the graph layer is typed). */
  objectType: string;
  limit?: number;
}

export interface KnowledgeStore {
  listObjectTypes(): Promise<string[]>;
  createObjectType(def: StoreObjectTypeDef): Promise<void>;
  createRelationType(def: StoreRelationTypeDef): Promise<void>;
  createEmbeddingDefinition(def: StoreEmbeddingDef): Promise<void>;
  upsertObject(obj: StoreObject): Promise<StoreObject>;
  /** Remove one object for good. False when there was nothing to remove. */
  deleteObject(id: string, typeName: string): Promise<boolean>;
  getObject(id: string, typeName: string): Promise<StoreObject | null>;
  /** Equality filter on properties; every criterion must match. */
  findObjects(typeName: string, filter: Record<string, unknown>, limit?: number): Promise<StoreObject[]>;
  addRelation(rel: StoreRelation): Promise<StoreRelation>;
  findRelations(query: RelationQuery): Promise<StoreRelation[]>;
  /**
   * Nearest objects to `queryText` under an embedding definition, most similar
   * first. Unfiltered: the engine's vector table holds no properties to
   * filter on, so callers fetch more than they need and filter here.
   */
  findSimilar(embeddingName: string, queryText: string, limit: number): Promise<StoreObject[]>;
  /** The relation types defined. Optional; without it the schema check creates them and ignores "already exists". */
  listRelationTypes?(): Promise<string[]>;
  /**
   * Every object of a type with only these properties: what the in-process
   * metadata cache is read from. Optional; without it the cache reads
   * `findObjects`, whole rows and all.
   */
  listMetadata?(typeName: string, columns: string[]): Promise<StoreObject[]>;
  /**
   * Counts the store's connections to its engine. A cache of what the store
   * holds is good for the connection it was read on only: after a reconnect
   * the engine may have been written to by someone else.
   */
  connectionEpoch?(): number | undefined;
  close(): Promise<void>;
}
