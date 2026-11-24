/**
 * Sorting and filtering for every list of deliverables (files runs publish
 * for the user): the project window and dashboard (`RecentDeliverables`),
 * the folder panel's 📦 mode (`ProjectFolderView`) and the phone's Info tab
 * (`SessionDeliverables`). One set of comparators, so the lists agree.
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

/** Where a list is shown; each remembers its own sort. */
export type DeliverableSurface = 'recent' | 'folder' | 'session';

const STORAGE_PREFIX = 'syndatis.deliverables.';

export function deliverableSortKey(surface: DeliverableSurface): string {
  return `${STORAGE_PREFIX}${surface}.sort`;
}

export function isDeliverableSort(value: unknown): value is DeliverableSort {
  return DELIVERABLE_SORTS.some((s) => s.value === value);
}

/** The sort last chosen on a surface, else newest first. */
export function readDeliverableSort(surface: DeliverableSurface): DeliverableSort {
  // Node 22 has a localStorage global whose methods are undefined unless it
  // was started with --localstorage-file, so probe the method (tests, SSR).
  try {
    if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return DEFAULT_DELIVERABLE_SORT;
    const stored = localStorage.getItem(deliverableSortKey(surface));
    return isDeliverableSort(stored) ? stored : DEFAULT_DELIVERABLE_SORT;
  } catch {
    return DEFAULT_DELIVERABLE_SORT;
  }
}

/** Remember a surface's sort for the next list it shows. The filter text is not kept. */
export function writeDeliverableSort(surface: DeliverableSurface, sort: DeliverableSort): void {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(deliverableSortKey(surface), sort);
    }
  } catch {
    /* storage unavailable: the choice lasts this view */
  }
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

/**
 * The items whose text contains every word of `query`, ignoring case. An
 * empty query keeps them all. `text` names what is searched (by default the
 * path; a list may add its project or directory).
 */
export function filterDeliverables<T extends SortableDeliverable>(
  items: readonly T[],
  query: string,
  text: (item: T) => string = (item) => item.path,
): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((item) => {
    const haystack = text(item).toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

/** Filter, then sort: what a list shows. */
export function arrangeDeliverables<T extends SortableDeliverable>(
  items: readonly T[],
  options: { sort: DeliverableSort; query: string; text?: (item: T) => string },
): T[] {
  return sortDeliverables(filterDeliverables(items, options.query, options.text), options.sort);
}

/** The line a list shows when the filter hides everything. */
export function noMatchesText(query: string): string {
  return `No deliverables match “${query.trim()}”.`;
}
