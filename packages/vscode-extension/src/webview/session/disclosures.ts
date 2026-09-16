/**
 * Open/closed state of the "Reasoning" / "Result" disclosures inside a
 * transcript entry.
 *
 * An entry's node has its HTML replaced whenever the entry changes — on every
 * token of a streaming reply — which threw away whatever the user had opened:
 * expanding the reasoning of a generating answer snapped shut on the next
 * delta. Each disclosure now carries a stable `data-disc` key, so the open set
 * can be read off the old markup and re-applied to the new.
 */

const SELECTOR = '.disclosure[data-disc]';

/** Keys of the disclosures currently open inside `node`. */
export function openDisclosures(node: ParentNode): Set<string> {
  const open = new Set<string>();
  for (const el of node.querySelectorAll<HTMLElement>(`${SELECTOR}.open`)) {
    const key = el.dataset.disc;
    if (key) open.add(key);
  }
  return open;
}

/** Re-open, in freshly rendered markup, every disclosure whose key is in `open`. */
export function restoreDisclosures(node: ParentNode, open: ReadonlySet<string>): void {
  if (open.size === 0) return;
  for (const el of node.querySelectorAll<HTMLElement>(SELECTOR)) {
    if (open.has(el.dataset.disc ?? '')) setDisclosureOpen(el, true);
  }
}

/** Flip one disclosure; returns its new state. */
export function toggleDisclosure(el: HTMLElement): boolean {
  const open = !el.classList.contains('open');
  setDisclosureOpen(el, open);
  return open;
}

export function setDisclosureOpen(el: HTMLElement, open: boolean): void {
  el.classList.toggle('open', open);
  const body = el.nextElementSibling as HTMLElement | null;
  if (!body) return;
  if (open) body.removeAttribute('hidden');
  else body.setAttribute('hidden', '');
}
