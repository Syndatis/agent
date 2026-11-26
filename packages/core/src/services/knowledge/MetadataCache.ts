/**
 * What is on file, kept in process: one row of metadata per knowledge entry
 * (type, subtype, topic, scope, status, last write), so the topic index and
 * the scope summary are answered without asking the engine.
 *
 * Without it, each of those questions would fetch every row whole: tens of
 * megabytes of JSON over stdio on a large base, during which the engine
 * answers no other agent, and an answer that size can exceed the MCP SDK's
 * stdio message cap and take the engine down.
 *
 * It sits between the knowledge base and its store, so every upsert and
 * delete the base makes passes through it; the base's mutators know nothing
 * about it. It is read from the engine once, the first time it is needed, and
 * again only after the store reconnects (the engine may have been written to
 * under another connection) or a write failed (whether it landed is unknown).
 */
import type {
  EntryMetadata,
  KnowledgeStore,
  RelationQuery,
  StoreEmbeddingDef,
  StoreObject,
  StoreObjectTypeDef,
  StoreRelation,
  StoreRelationTypeDef,
} from './types.js';

export type { EntryMetadata };

/** The properties a metadata row is made of: what an engine that can project is asked for. */
const METADATA_COLUMNS = ['type', 'subtype', 'topic', 'scope', 'scope_id', 'status', 'updated_at'];

/** A write as the cache sees it: the row's new metadata, or none for a delete. */
type Change = { id: string; row?: EntryMetadata };

export class MetadataCachingStore implements KnowledgeStore {
  private rows: Map<string, EntryMetadata> | null = null;
  private loading: Promise<ReadonlyMap<string, EntryMetadata>> | null = null;
  /**
   * Writes that landed while the rows were being read. The read may or may
   * not include them, so they are replayed over it; a replayed upsert sets
   * the state it wrote, which is right either way.
   */
  private pending: Change[] | null = null;
  /** The store's connection the rows were read on. */
  private epoch: number | undefined;
  /** Bumped by every invalidation, so a read started before one is not installed after it. */
  private generation = 0;

  /** Present when the inner store can list them. */
  readonly listRelationTypes?: () => Promise<string[]>;

  constructor(
    private readonly inner: KnowledgeStore,
    private readonly typeName: string,
    private readonly toMetadata: (obj: StoreObject) => EntryMetadata,
  ) {
    if (inner.listRelationTypes) this.listRelationTypes = () => inner.listRelationTypes!();
  }

  /** Every row's metadata, read from the engine the first time and kept current after. */
  async metadata(): Promise<ReadonlyMap<string, EntryMetadata>> {
    const current = this.peek();
    if (current) return current;
    if (!this.loading) {
      const generation = this.generation;
      const pending: Change[] = [];
      this.pending = pending;
      this.loading = this.listMetadata(this.typeName, METADATA_COLUMNS)
        .then((objects) => {
          const rows = new Map(objects.map((o) => [String(o.id), this.toMetadata(o)] as const));
          for (const change of pending) apply(rows, change);
          if (generation === this.generation) {
            this.rows = rows;
            this.epoch = this.inner.connectionEpoch?.();
          }
          return rows;
        })
        .finally(() => {
          if (this.pending === pending) this.pending = null;
          this.loading = null;
        });
    }
    return this.loading;
  }

  /** The rows if they are in memory and current; never waits on the engine. */
  peek(): ReadonlyMap<string, EntryMetadata> | undefined {
    if (!this.rows) return undefined;
    if (this.inner.connectionEpoch && this.inner.connectionEpoch() !== this.epoch) {
      this.rows = null;
      return undefined;
    }
    return this.rows;
  }

  /** Forget the rows; the next reader reads them again. */
  invalidate(): void {
    this.rows = null;
    this.generation += 1;
  }

  private record(change: Change): void {
    if (this.rows) apply(this.rows, change);
    this.pending?.push(change);
  }

  // ---- the store, written through ----------------------------------------

  async upsertObject(obj: StoreObject): Promise<StoreObject> {
    const ours = obj.object_type_name === this.typeName;
    let stored: StoreObject;
    try {
      stored = await this.inner.upsertObject(obj);
    } catch (err) {
      if (ours) this.invalidate();
      throw err;
    }
    if (ours) this.record({ id: String(obj.id), row: this.toMetadata(obj) });
    return stored;
  }

  async deleteObject(id: string, typeName: string): Promise<boolean> {
    const ours = typeName === this.typeName;
    let removed: boolean;
    try {
      removed = await this.inner.deleteObject(id, typeName);
    } catch (err) {
      if (ours) this.invalidate();
      throw err;
    }
    if (ours) this.record({ id });
    return removed;
  }

  /** The one read that fills the cache. */
  listMetadata(typeName: string, columns: string[]): Promise<StoreObject[]> {
    return this.inner.listMetadata
      ? this.inner.listMetadata(typeName, columns)
      : this.inner.findObjects(typeName, {});
  }

  async close(): Promise<void> {
    this.invalidate();
    await this.inner.close();
  }

  // ---- the store, passed through -------------------------------------------

  connectionEpoch(): number | undefined {
    return this.inner.connectionEpoch?.();
  }

  listObjectTypes(): Promise<string[]> {
    return this.inner.listObjectTypes();
  }

  createObjectType(def: StoreObjectTypeDef): Promise<void> {
    return this.inner.createObjectType(def);
  }

  createRelationType(def: StoreRelationTypeDef): Promise<void> {
    return this.inner.createRelationType(def);
  }

  createEmbeddingDefinition(def: StoreEmbeddingDef): Promise<void> {
    return this.inner.createEmbeddingDefinition(def);
  }

  getObject(id: string, typeName: string): Promise<StoreObject | null> {
    return this.inner.getObject(id, typeName);
  }

  findObjects(typeName: string, filter: Record<string, unknown>, limit?: number): Promise<StoreObject[]> {
    return this.inner.findObjects(typeName, filter, limit);
  }

  addRelation(rel: StoreRelation): Promise<StoreRelation> {
    return this.inner.addRelation(rel);
  }

  findRelations(query: RelationQuery): Promise<StoreRelation[]> {
    return this.inner.findRelations(query);
  }

  findSimilar(embeddingName: string, queryText: string, limit: number): Promise<StoreObject[]> {
    return this.inner.findSimilar(embeddingName, queryText, limit);
  }
}

function apply(rows: Map<string, EntryMetadata>, change: Change): void {
  if (change.row) rows.set(change.id, change.row);
  else rows.delete(change.id);
}
