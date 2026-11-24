/**
 * Sort orders for the deliverable pickers (a session's, a project's). The
 * same orders as the desktop client's lists (`packages/desktop/src/lib/
 * deliverable-sort.ts`); an extension cannot import another package's source,
 * so the comparators are repeated here. Filtering is the quick pick's own:
 * typing narrows the rows by name, date and directory.
 */
import * as vscode from 'vscode';

export type DeliverableSort = 'newest' | 'oldest' | 'name' | 'name-desc' | 'largest';

export const DELIVERABLE_SORTS: ReadonlyArray<{ value: DeliverableSort; label: string }> = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A→Z' },
  { value: 'name-desc', label: 'Name Z→A' },
  { value: 'largest', label: 'Largest first' },
];

/** Which picker a sort belongs to; each remembers its own. */
export type DeliverableSurface = 'recent' | 'session';

interface Sortable { path: string; modified: string; size: number }

function time(iso: string): number {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? -Infinity : at;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a: Sortable, b: Sortable) => collator.compare(a.path, b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const byNewest = (a: Sortable, b: Sortable) => time(b.modified) - time(a.modified);

const COMPARATORS: Record<DeliverableSort, (a: Sortable, b: Sortable) => number> = {
  newest: byNewest,
  oldest: (a, b) => time(a.modified) - time(b.modified),
  name: byName,
  'name-desc': (a, b) => byName(b, a),
  largest: (a, b) => b.size - a.size || byNewest(a, b),
};

/** A sorted copy; ties keep the server's order. */
export function sortDeliverables<T extends Sortable>(items: readonly T[], sort: DeliverableSort): T[] {
  return [...items].sort(COMPARATORS[sort] ?? byNewest);
}

export function isDeliverableSort(value: unknown): value is DeliverableSort {
  return DELIVERABLE_SORTS.some((s) => s.value === value);
}

const memoryKey = (surface: DeliverableSurface) => `syndatis.deliverables.${surface}.sort`;

/** The sort last chosen in this picker (kept in globalState, so it follows the user), else newest first. */
export function rememberedSort(memory: vscode.Memento | undefined, surface: DeliverableSurface): DeliverableSort {
  const stored = memory?.get<string>(memoryKey(surface));
  return isDeliverableSort(stored) ? stored : 'newest';
}

export async function rememberSort(memory: vscode.Memento | undefined, surface: DeliverableSurface, sort: DeliverableSort): Promise<void> {
  await memory?.update(memoryKey(surface), sort);
}

const labelOf = (sort: DeliverableSort) => DELIVERABLE_SORTS.find((s) => s.value === sort)?.label ?? sort;

/** The row at the top of a picker that changes its order; it stays while the user filters. */
export function sortRow(sort: DeliverableSort): vscode.QuickPickItem & { sortRow: true } {
  return { label: `$(list-ordered) Sort: ${labelOf(sort)}`, description: 'pick to sort another way', alwaysShow: true, sortRow: true };
}

export function sortChoices(current: DeliverableSort): Array<vscode.QuickPickItem & { sort: DeliverableSort }> {
  return DELIVERABLE_SORTS.map((s) => ({
    label: `${s.value === current ? '$(check)' : '$(blank)'} ${s.label}`,
    sort: s.value,
  }));
}

/** Ask for another order; undefined when the user backs out. */
export async function pickSort(current: DeliverableSort): Promise<DeliverableSort | undefined> {
  const picked = await vscode.window.showQuickPick(sortChoices(current), { title: 'Sort deliverables', placeHolder: `Now: ${labelOf(current)}` });
  return picked?.sort;
}
