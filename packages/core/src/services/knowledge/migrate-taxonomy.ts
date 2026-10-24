/**
 * Bringing the entries on file into the taxonomy agents now write to
 * (taxonomy.ts): types onto KNOWLEDGE_TYPES, each subtype folded into a
 * `subtype:<x>` tag with the subtype set to `general`, and dated claims
 * re-typed as records where the heuristic is confident (borderline ones are
 * listed, not changed). Scope is left alone.
 *
 * Properties are changed in place: no new version, no supersession, no new
 * `updated_at` — this re-files what is there, it does not change any claim.
 * A re-typed entry keeps its old type as a `was-type:<x>` tag, so the step
 * can be undone from the tags alone.
 *
 * Only live claims are touched. The activity log keeps its project id in
 * `subtype` and a guideline its area, both read by their tools; superseded
 * history is left as it was written.
 */
import { ACTIVITY_LOG_TYPE, fromObject, GUIDELINE_TYPE, KNOWLEDGE_OBJECT_TYPE } from './KnowledgeBase.js';
import {
  classifyRecord,
  DEFAULT_SUBTYPE,
  describeSignals,
  RECORD_TYPE,
  recordSignals,
  resolveAgentType,
} from './taxonomy.js';
import type { KnowledgeEntry, KnowledgeStore, StoreObject } from './types.js';

export interface TaxonomyChange {
  id: string;
  title: string;
  scope: string;
  topic: string;
  from: { type: string; subtype: string };
  to: { type: string; subtype: string };
  /** Tags added, besides the ones already there. */
  addTags: string[];
  /** Why the type changed, when it did: `variant` (library/gpu → library) or `record`. */
  retyped?: 'variant' | 'record';
}

export interface BorderlineRecord {
  id: string;
  title: string;
  type: string;
  topic: string;
  scope: string;
  signals: string[];
}

export interface TaxonomyPlan {
  /** Live claims looked at (the activity log, guidelines and superseded rows are not). */
  examined: number;
  changes: TaxonomyChange[];
  /** Dated claims the heuristic was not sure of: listed, left as they are. */
  borderline: BorderlineRecord[];
  /** Types the mapping does not know: left as they are. */
  unmapped: Array<{ id: string; type: string }>;
  counts: {
    /** `from → to`: how many entries. */
    types: Record<string, number>;
    /** Entries whose subtype was folded into a tag. */
    subtypesFolded: number;
    /** Distinct subtypes folded, with how many entries carried each. */
    subtypes: Record<string, number>;
    /** Claims carrying an ISO date in title or content. */
    dated: number;
    records: number;
    borderline: number;
    unchanged: number;
  };
}

const INTERNAL = new Set([ACTIVITY_LOG_TYPE, GUIDELINE_TYPE]);
const LIVE = new Set(['active', 'conflict']);

/** What the migration would do to these entries; changes nothing. */
export function planTaxonomyMigration(entries: KnowledgeEntry[]): TaxonomyPlan {
  const plan: TaxonomyPlan = {
    examined: 0,
    changes: [],
    borderline: [],
    unmapped: [],
    counts: { types: {}, subtypesFolded: 0, subtypes: {}, dated: 0, records: 0, borderline: 0, unchanged: 0 },
  };
  const bump = (table: Record<string, number>, key: string) => { table[key] = (table[key] ?? 0) + 1; };
  for (const e of entries) {
    if (!LIVE.has(e.status) || INTERNAL.has(e.type)) continue;
    plan.examined += 1;
    const addTags: string[] = [];
    let type = e.type;
    let retyped: TaxonomyChange['retyped'];
    try {
      const resolved = resolveAgentType(e.type);
      if (resolved.type !== e.type) {
        type = resolved.type;
        retyped = 'variant';
        if (resolved.qualifier) addTags.push(`subtype:${resolved.qualifier}`);
      }
    } catch {
      plan.unmapped.push({ id: e.id, type: e.type });
    }
    const signals = recordSignals(e.title, e.content);
    if (signals.titleDate || signals.contentDate) plan.counts.dated += 1;
    if (type !== RECORD_TYPE) {
      const verdict = classifyRecord(e);
      if (verdict === 'record') {
        type = RECORD_TYPE;
        retyped = 'record';
      } else if (verdict === 'borderline') {
        plan.borderline.push({ id: e.id, title: e.title, type, topic: e.topic, scope: scopeLabel(e), signals: describeSignals(signals) });
      }
    }
    if (type !== e.type) {
      addTags.push(`was-type:${e.type}`);
      bump(plan.counts.types, `${e.type} → ${type}`);
      if (type === RECORD_TYPE) plan.counts.records += 1;
    }
    const subtype = e.subtype || DEFAULT_SUBTYPE;
    if (subtype !== DEFAULT_SUBTYPE) {
      addTags.push(`subtype:${subtype}`);
      plan.counts.subtypesFolded += 1;
      bump(plan.counts.subtypes, subtype);
    }
    const newTags = [...new Set(addTags)].filter((t) => !e.tags.includes(t));
    if (type === e.type && e.subtype === DEFAULT_SUBTYPE && newTags.length === 0) {
      plan.counts.unchanged += 1;
      continue;
    }
    plan.changes.push({
      id: e.id,
      title: e.title,
      scope: scopeLabel(e),
      topic: e.topic,
      from: { type: e.type, subtype: e.subtype },
      to: { type, subtype: DEFAULT_SUBTYPE },
      addTags: newTags,
      ...(retyped && type !== e.type ? { retyped } : {}),
    });
  }
  // The most record-like first: they are the ones a person reading the list should decide on.
  plan.borderline.sort((a, b) => b.signals.length - a.signals.length);
  plan.counts.borderline = plan.borderline.length;
  return plan;
}

export interface TaxonomyApplyResult {
  updated: number;
  /** Entries left alone: gone, superseded, or changed since the plan was made. */
  skipped: Array<{ id: string; reason: string }>;
  failed: Array<{ id: string; error: string }>;
}

/**
 * Carry the plan out through the store, one entry at a time: each is read
 * again, checked to still be what the plan saw, and written back with its
 * new type, subtype and tags and every other property untouched. Through
 * Grizabella that is an upsert of the same id, which rewrites the SQLite row
 * and the graph node and re-embeds the entry (from the same text).
 */
export async function applyTaxonomyMigration(
  store: KnowledgeStore,
  plan: TaxonomyPlan,
  onProgress?: (done: number, total: number) => void,
): Promise<TaxonomyApplyResult> {
  const result: TaxonomyApplyResult = { updated: 0, skipped: [], failed: [] };
  let done = 0;
  for (const change of plan.changes) {
    done += 1;
    try {
      const obj = await store.getObject(change.id, KNOWLEDGE_OBJECT_TYPE);
      if (!obj) {
        result.skipped.push({ id: change.id, reason: 'no longer on file' });
        continue;
      }
      const current = fromObject(obj);
      if (!LIVE.has(current.status)) {
        result.skipped.push({ id: change.id, reason: `now ${current.status}` });
        continue;
      }
      if (current.type !== change.from.type || current.subtype !== change.from.subtype) {
        result.skipped.push({ id: change.id, reason: `re-filed since the plan (${current.type}/${current.subtype})` });
        continue;
      }
      const tags = [...new Set([...current.tags, ...change.addTags])];
      const next: StoreObject = {
        id: obj.id,
        object_type_name: KNOWLEDGE_OBJECT_TYPE,
        properties: {
          ...obj.properties,
          type: change.to.type,
          subtype: change.to.subtype,
          tags: tags.length ? tags.join(',') : null,
        },
      };
      await store.upsertObject(next);
      result.updated += 1;
    } catch (err) {
      result.failed.push({ id: change.id, error: err instanceof Error ? err.message : String(err) });
    }
    onProgress?.(done, plan.changes.length);
  }
  return result;
}

/**
 * The plan as text: what each step does, with counts and samples. What
 * `--dry-run` prints.
 */
export function renderTaxonomyPlan(plan: TaxonomyPlan, options: { samples?: number; allBorderline?: boolean } = {}): string {
  const samples = options.samples ?? 12;
  const lines: string[] = [];
  const c = plan.counts;
  lines.push(`Live claims examined: ${plan.examined} (activity log, guidelines and superseded rows are not touched)`);
  lines.push(`Entries to update in place: ${plan.changes.length}; unchanged: ${c.unchanged}`);
  lines.push('');
  lines.push('Type changes:');
  for (const [k, n] of Object.entries(c.types).sort((a, b) => b[1] - a[1])) lines.push(`  ${k}: ${n}`);
  if (Object.keys(c.types).length === 0) lines.push('  (none)');
  if (plan.unmapped.length) {
    lines.push(`  unmapped types, left alone: ${[...new Set(plan.unmapped.map((u) => u.type))].join(', ')} (${plan.unmapped.length} entries)`);
  }
  lines.push('');
  const subtypes = Object.entries(c.subtypes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  lines.push(`Subtypes folded into a subtype:<x> tag (subtype set to '${DEFAULT_SUBTYPE}'): ${c.subtypesFolded} entries, ${subtypes.length} distinct subtypes`);
  lines.push(`  ${subtypes.slice(0, 40).map(([s, n]) => `${s} ${n}`).join(', ')}${subtypes.length > 40 ? `, … ${subtypes.length - 40} more` : ''}`);
  lines.push('');
  const records = plan.changes.filter((ch) => ch.to.type === RECORD_TYPE && ch.from.type !== RECORD_TYPE);
  const byFrom: Record<string, number> = {};
  const byScope: Record<string, number> = {};
  for (const r of records) {
    byFrom[r.from.type] = (byFrom[r.from.type] ?? 0) + 1;
    const scope = r.scope.split(':')[0];
    byScope[scope] = (byScope[scope] ?? 0) + 1;
  }
  lines.push(`Claims carrying a date: ${c.dated}`);
  lines.push(`Re-typed as record (confident): ${c.records} — from ${fmt(byFrom)}; scope ${fmt(byScope)}`);
  for (const r of records.slice(0, samples)) lines.push(`  + [${r.from.type}/${r.topic}] ${clip(r.title)}  (${r.scope})`);
  lines.push('');
  lines.push(`Borderline, listed and left as claims: ${c.borderline}`);
  const shown = options.allBorderline ? plan.borderline : plan.borderline.slice(0, samples);
  for (const b of shown) lines.push(`  ? ${b.id} [${b.type}/${b.topic}] ${clip(b.title)}  (${b.scope}; ${b.signals.join(', ')})`);
  if (shown.length < plan.borderline.length) lines.push(`  … ${plan.borderline.length - shown.length} more (--all-borderline, or --out <file.json>)`);
  return lines.join('\n');
}

function fmt(table: Record<string, number>): string {
  const parts = Object.entries(table).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`);
  return parts.length ? parts.join(', ') : 'none';
}

function clip(text: string, max = 110): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function scopeLabel(e: KnowledgeEntry): string {
  return e.scopeId ? `${e.scope}:${e.scopeId}` : e.scope;
}
