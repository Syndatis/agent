/**
 * Sort orders for the deliverable pickers (a session's, a project's): api-client's
 * orders and comparators, the ones the desktop lists use. What is kept here
 * is the extension's: the choice remembered in globalState and the quick-pick
 * rows that change it. Filtering is the quick pick's own: typing narrows the
 * rows by name, date and directory.
 */
import { DELIVERABLE_SORTS, isDeliverableSort, type DeliverableSort } from '@syndatis-agent/api-client';
import * as vscode from 'vscode';

export { sortDeliverables, type DeliverableSort } from '@syndatis-agent/api-client';

/** Which picker a sort belongs to; each remembers its own. */
export type DeliverableSurface = 'recent' | 'session';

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
