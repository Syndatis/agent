/**
 * The shared knowledge base: what agents have established about libraries,
 * tools, APIs and projects, filed by `type / subtype / topic` and kept in a
 * Grizabella store (relational + vector + graph). These are the domain shapes;
 * the store contract at the bottom is the slice of Grizabella the base needs,
 * so tests can stand in an in-memory store for the real MCP server.
 */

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
  /** Broad kind: `library`, `tool`, `api`, `project`, `convention`, `hardware`… */
  type: string;
  /** Narrower kind inside the type: `ml`, `web`, `build`… */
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
  /** The project directory the knowledge was learned in, when there was one. */
  project?: string;
  version: number;
  /** For a superseded entry: the id of what replaced it, if anything did. */
  supersededBy?: string;
  /** Free-form note, e.g. why an entry was retired. */
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NewKnowledgeEntry {
  type: string;
  subtype: string;
  topic: string;
  title: string;
  content: string;
  evidence?: string;
  confidence?: KnowledgeConfidence;
  tags?: string[];
  origin?: string;
  project?: string;
}

export interface KnowledgeEntryChanges {
  title?: string;
  content?: string;
  evidence?: string;
  confidence?: KnowledgeConfidence;
  tags?: string[];
  type?: string;
  subtype?: string;
  topic?: string;
}

export interface KnowledgeQuery {
  type?: string;
  subtype?: string;
  topic?: string;
  /** Free text: a question or a description; matched semantically. */
  text?: string;
  limit?: number;
  includeSuperseded?: boolean;
}

export interface KnowledgeTopic {
  type: string;
  subtype: string;
  topic: string;
  /** Live entries (active + conflict). */
  count: number;
  conflicts: number;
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
  getObject(id: string, typeName: string): Promise<StoreObject | null>;
  /** Equality filter on properties; every criterion must match. */
  findObjects(typeName: string, filter: Record<string, unknown>, limit?: number): Promise<StoreObject[]>;
  addRelation(rel: StoreRelation): Promise<StoreRelation>;
  findRelations(query: RelationQuery): Promise<StoreRelation[]>;
  /**
   * Nearest objects to `queryText` under an embedding definition, most similar
   * first. `filterCondition` is a SQL-style predicate over the object's
   * properties (`status = 'active' AND type = 'library'`).
   */
  findSimilar(embeddingName: string, queryText: string, limit: number, filterCondition?: string): Promise<StoreObject[]>;
  close(): Promise<void>;
}
