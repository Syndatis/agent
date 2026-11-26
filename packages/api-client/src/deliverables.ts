/**
 * The orders a list of deliverables can be shown in, one set of comparators
 * for every client so their lists agree. Where a client keeps the user's
 * choice, and how it offers it, is its own.
 */

export type DeliverableSort = 'newest' | 'oldest' | 'name' | 'name-desc' | 'largest';

/** The default: what was just published is what the user is after. */
export const DEFAULT_DELIVERABLE_SORT: DeliverableSort = 'newest';

export const DELIVERABLE_SORTS: ReadonlyArray<{ value: DeliverableSort; label: string }> = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A→Z' },
  { value: 'name-desc', label: 'Name Z→A' },
  { value: 'largest', label: 'Largest first' },
];

/** What a row needs to be sorted: its name as shown, when it last changed, its size. */
export interface SortableDeliverable {
  path: string;
  modified: string;
  size: number;
}

export function isDeliverableSort(value: unknown): value is DeliverableSort {
  return DELIVERABLE_SORTS.some((s) => s.value === value);
}

/** A date that does not parse sorts as the oldest. */
function time(iso: string): number {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? -Infinity : at;
}

/** Natural and case-blind: `report-2` before `report-10`, `Notes.md` beside `notes.md`. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const byName = (a: SortableDeliverable, b: SortableDeliverable) => collator.compare(a.path, b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const byNewest = (a: SortableDeliverable, b: SortableDeliverable) => time(b.modified) - time(a.modified);

const COMPARATORS: Record<DeliverableSort, (a: SortableDeliverable, b: SortableDeliverable) => number> = {
  newest: byNewest,
  oldest: (a, b) => time(a.modified) - time(b.modified),
  name: byName,
  'name-desc': (a, b) => byName(b, a),
  largest: (a, b) => b.size - a.size || byNewest(a, b),
};

/**
 * A sorted copy; the input is left as it was. The sort is stable: rows that
 * tie (the same time, the same size) keep the order they came in, which for
 * a server listing is its own newest-first order.
 */
export function sortDeliverables<T extends SortableDeliverable>(items: readonly T[], sort: DeliverableSort): T[] {
  return [...items].sort(COMPARATORS[sort] ?? byNewest);
}
