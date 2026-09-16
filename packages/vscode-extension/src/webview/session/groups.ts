/**
 * Collapse state of the nested subagent / workflow boxes.
 *
 * A box is collapsed by a class on its element; the set of collapsed keys is
 * kept alongside so a box re-created on the next render (every entry's boxes
 * are resolved by key) comes back the way the user left it.
 */

export function setGroupCollapsed(box: HTMLElement, collapsed: boolean, collapsedKeys: Set<string>): void {
  box.classList.toggle('collapsed', collapsed);
  const key = box.dataset.key ?? '';
  if (collapsed) collapsedKeys.add(key);
  else collapsedKeys.delete(key);
}

/** The box and every box nested inside it. */
export function setSubtreeCollapsed(box: HTMLElement, collapsed: boolean, collapsedKeys: Set<string>): void {
  setGroupCollapsed(box, collapsed, collapsedKeys);
  for (const inner of box.querySelectorAll<HTMLElement>('.group')) {
    setGroupCollapsed(inner, collapsed, collapsedKeys);
  }
}

/** Every box in the transcript. */
export function setAllCollapsed(container: ParentNode, collapsed: boolean, collapsedKeys: Set<string>): void {
  for (const box of container.querySelectorAll<HTMLElement>('.group')) {
    setGroupCollapsed(box, collapsed, collapsedKeys);
  }
}

/**
 * Open every box on the way down to `box`, and `box` itself, so that scrolling
 * to it lands on something visible rather than inside a folded parent.
 */
export function revealGroup(box: HTMLElement, collapsedKeys: Set<string>): void {
  let el: HTMLElement | null = box;
  while (el) {
    if (el.classList.contains('group')) setGroupCollapsed(el, false, collapsedKeys);
    el = el.parentElement;
  }
}
