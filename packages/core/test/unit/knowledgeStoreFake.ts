/**
 * An in-memory stand-in for Grizabella with the semantics the knowledge base
 * relies on: exact-match `findObjects`, relations, and a bag-of-words
 * "embedding" for `findSimilar` that honours the SQL-style predicate the base
 * builds (`k = 'v' AND k IN ('a','b')`).
 */
import type {
  KnowledgeStore,
  RelationQuery,
  StoreEmbeddingDef,
  StoreObject,
  StoreObjectTypeDef,
  StoreRelation,
  StoreRelationTypeDef,
} from '../../src/services/knowledge/types.js';

export class InMemoryKnowledgeStore implements KnowledgeStore {
  readonly objectTypes = new Map<string, StoreObjectTypeDef>();
  readonly relationTypes = new Map<string, StoreRelationTypeDef>();
  readonly embeddings = new Map<string, StoreEmbeddingDef>();
  /**
   * Keyed by type AND id, as the engine is: `get_object_by_id` and
   * `delete_object` both take a type name, so one id may exist in two types —
   * which is exactly what a schema migration produces while it runs.
   */
  readonly objects = new Map<string, StoreObject>();
  readonly relations: StoreRelation[] = [];
  /** Counts, so a test can pin how the base talks to the store. */
  readonly calls: Record<string, number> = {};
  /** Set to make `findSimilar` throw, as a store without embeddings would. */
  similarityBroken = false;

  private tick(name: string): void {
    this.calls[name] = (this.calls[name] ?? 0) + 1;
  }

  async listObjectTypes(): Promise<string[]> {
    this.tick('listObjectTypes');
    return [...this.objectTypes.keys()];
  }

  async createObjectType(def: StoreObjectTypeDef): Promise<void> {
    this.tick('createObjectType');
    if (this.objectTypes.has(def.name)) throw new Error(`Object type ${def.name} already exists`);
    this.objectTypes.set(def.name, def);
  }

  async createRelationType(def: StoreRelationTypeDef): Promise<void> {
    this.tick('createRelationType');
    this.relationTypes.set(def.name, def);
  }

  async createEmbeddingDefinition(def: StoreEmbeddingDef): Promise<void> {
    this.tick('createEmbeddingDefinition');
    this.embeddings.set(def.name, def);
  }

  async upsertObject(obj: StoreObject): Promise<StoreObject> {
    this.tick('upsertObject');
    if (!this.objectTypes.has(obj.object_type_name)) throw new Error(`Unknown object type ${obj.object_type_name}`);
    const stored = { ...obj, properties: { ...obj.properties }, upsert_date: new Date().toISOString() };
    this.objects.set(key(obj.id, obj.object_type_name), stored);
    return stored;
  }

  async deleteObject(id: string, typeName: string): Promise<boolean> {
    this.tick('deleteObject');
    if (!this.objects.has(key(id, typeName))) return false;
    this.objects.delete(key(id, typeName));
    // A deleted entry leaves no dangling history links behind.
    for (let i = this.relations.length - 1; i >= 0; i--) {
      const r = this.relations[i];
      if (r.source_object_instance_id === id || r.target_object_instance_id === id) {
        this.relations.splice(i, 1);
      }
    }
    return true;
  }

  async getObject(id: string, typeName: string): Promise<StoreObject | null> {
    this.tick('getObject');
    return this.objects.get(key(id, typeName)) ?? null;
  }

  async findObjects(typeName: string, filter: Record<string, unknown>, limit?: number): Promise<StoreObject[]> {
    this.tick('findObjects');
    const out = [...this.objects.values()].filter(
      (o) => o.object_type_name === typeName && Object.entries(filter).every(([k, v]) => o.properties[k] === v),
    );
    return limit ? out.slice(0, limit) : out;
  }

  async addRelation(rel: StoreRelation): Promise<StoreRelation> {
    this.tick('addRelation');
    this.relations.push(rel);
    return rel;
  }

  async findRelations(query: RelationQuery): Promise<StoreRelation[]> {
    this.tick('findRelations');
    const out = this.relations.filter(
      (r) =>
        (!query.relationType || r.relation_type_name === query.relationType) &&
        (!query.sourceId || r.source_object_instance_id === query.sourceId) &&
        (!query.targetId || r.target_object_instance_id === query.targetId),
    );
    return query.limit ? out.slice(0, query.limit) : out;
  }

  async findSimilar(embeddingName: string, queryText: string, limit: number, filterCondition?: string): Promise<StoreObject[]> {
    this.tick('findSimilar');
    if (this.similarityBroken) throw new Error('embeddings unavailable');
    const def = this.embeddings.get(embeddingName);
    if (!def) throw new Error(`Unknown embedding ${embeddingName}`);
    const predicate = parsePredicate(filterCondition);
    const q = bag(queryText);
    return [...this.objects.values()]
      .filter((o) => o.object_type_name === def.object_type_name && predicate(o.properties))
      .map((o) => ({ o, score: cosine(q, bag(String(o.properties[def.source_property_name] ?? ''))) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      // As the engine does: the distance rides along as `_similarity_score`
      // (squared L2 on its scaled vectors, i.e. 607 · (1 − cosine)).
      .map(({ o, score }) => ({ ...o, properties: { ...o.properties, _similarity_score: 607.15 * (1 - score) } }));
  }

  async close(): Promise<void> {
    this.tick('close');
  }
}

function bag(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of text.toLowerCase().split(/[^a-z0-9_.]+/)) {
    if (word.length < 3) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [w, c] of a) {
    na += c * c;
    const d = b.get(w);
    if (d) dot += c * d;
  }
  for (const c of b.values()) nb += c * c;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** `k = 'v' AND k IN ('a','b')` → a predicate over properties. */
function parsePredicate(condition: string | undefined): (props: Record<string, unknown>) => boolean {
  if (!condition?.trim()) return () => true;
  const clauses = condition.split(/\s+AND\s+/i).map((clause) => {
    const eq = clause.match(/^\s*(\w+)\s*=\s*'((?:[^']|'')*)'\s*$/);
    if (eq) {
      const [, key, value] = eq;
      return (p: Record<string, unknown>) => p[key] === value.replace(/''/g, "'");
    }
    const inList = clause.match(/^\s*(\w+)\s+IN\s*\((.*)\)\s*$/i);
    if (inList) {
      const [, key, raw] = inList;
      const values = [...raw.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
      return (p: Record<string, unknown>) => values.includes(String(p[key]));
    }
    throw new Error(`fake store cannot parse predicate clause: ${clause}`);
  });
  return (props) => clauses.every((c) => c(props));
}

/** The map key: one id may live in several object types at once. */
export function key(id: string, typeName: string): string {
  return `${typeName}\u0000${id}`;
}
