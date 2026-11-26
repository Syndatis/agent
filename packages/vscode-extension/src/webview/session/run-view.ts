/**
 * A subagent run the outline replay left closed, once its steps are read.
 *
 * `projectRun` gives the run's own transcript; its entries carry paths
 * relative to the run's box (a workflow state inside the subagent, say).
 * They are drawn in order, nested under one disclosure per box, each closed
 * until opened. The disclosure keys carry the run id, so what the user opened
 * survives a re-render of the entry (see `disclosures.ts`).
 */
import { isGroupVisible, visibleEntries, type Entry, type ViewState } from '@syndatis-agent/session-view';

import { escapeHtml } from '../markdown';

interface Box {
  key: string;
  items: Array<Box | Entry>;
}

function isBox(item: Box | Entry): item is Box {
  return 'items' in item;
}

/** A box's display name: the one the projection registered, else the last segment of its key. */
export function groupLabel(state: ViewState, key: string): string {
  const label = state.groupLabels[key];
  if (label) return label;
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

export function runBodyHtml(run: ViewState, runId: string, entryHtml: (entry: Entry) => string): string {
  const root: Box = { key: '', items: [] };
  const boxes = new Map<string, Box>();
  for (const entry of visibleEntries(run)) {
    let parent = root;
    for (const key of (entry as { path?: string[] }).path ?? []) {
      // A one-iteration wrapper is chrome; its contents belong to the step.
      if (!isGroupVisible(run, key)) continue;
      let box = boxes.get(key);
      if (!box) {
        box = { key, items: [] };
        boxes.set(key, box);
        parent.items.push(box);
      }
      parent = box;
    }
    parent.items.push(entry);
  }
  if (root.items.length === 0) return `<div class="run-note">This run has no steps to show.</div>`;
  const draw = (items: Array<Box | Entry>): string =>
    items
      .map((item) =>
        isBox(item)
          ? `<div class="disclosure run-group" data-disc="run:${escapeHtml(runId)}:${escapeHtml(item.key)}">${escapeHtml(groupLabel(run, item.key))}` +
            ` <span class="group-count">${item.items.length}</span></div>` +
            `<div class="run-group-body" hidden>${draw(item.items)}</div>`
          : `<div class="entry entry-${item.kind}">${entryHtml(item)}</div>`,
      )
      .join('');
  return `<div class="run-body">${draw(root.items)}</div>`;
}
