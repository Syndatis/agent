// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { OUTLINE_ROOT_KEY, buildOutline, buildOutlineTree, outlineHtml, outlineKeys } from '../../src/webview/session/outline';

function box(key: string, header: string, ...children: Array<HTMLElement | string>): HTMLElement {
  const el = document.createElement('div');
  el.className = 'group';
  el.dataset.key = key;
  el.innerHTML = `<div class="group-header" data-group-key="${key}">${header}</div><div class="group-body"></div>`;
  const body = el.querySelector('.group-body')!;
  for (const c of children) {
    if (typeof c === 'string') {
      const e = document.createElement('div');
      e.className = 'entry';
      e.innerHTML = c;
      body.appendChild(e);
    } else body.appendChild(c);
  }
  return el;
}

const decor = {
  labelOf: (key: string) => ({ coder: 'Coder', 'coder/edit': 'edit', 'coder/edit#2': 'iteration 2', researcher: 'Researcher' })[key] ?? key,
  tallyOf: (el: HTMLElement) => el.querySelector(':scope > .group-header .group-meter, :scope > .group-header .group-count')?.textContent ?? '',
};

function sample(): HTMLElement {
  const root = document.createElement('main');
  const userTurn = document.createElement('div');
  userTurn.className = 'entry entry-user';
  root.append(
    userTurn,
    box(
      'coder',
      '<span class="group-count">2</span>',
      box('coder/edit', '<span class="group-meter">3 / 5</span>', '<div class="bubble"></div>', box('coder/edit#2', '', '<span class="streaming"></span>')),
    ),
    box('researcher', '<span class="group-count">1</span>', '<div class="bubble"></div>'),
  );
  return root;
}

/** How many `.outline-children` blocks a row sits inside — its indent level. */
function depthOf(row: HTMLElement): number {
  let depth = 0;
  for (let el = row.parentElement; el; el = el.parentElement) if (el.classList.contains('outline-children')) depth++;
  return depth;
}

describe('outline', () => {
  it('mirrors the nesting and order of the transcript boxes', () => {
    const nodes = buildOutline(sample(), decor);
    expect(nodes.map((n) => n.key)).toEqual(['coder', 'researcher']);
    expect(nodes[0].children.map((n) => n.key)).toEqual(['coder/edit']);
    expect(nodes[0].children[0].children.map((n) => n.key)).toEqual(['coder/edit#2']);
    expect(nodes[0].children[0].tally).toBe('3 / 5');
    expect(nodes[1].tally).toBe('1');
  });

  it('marks the boxes with something still streaming inside as active', () => {
    const nodes = buildOutline(sample(), decor);
    expect(nodes[0].active).toBe(true);
    expect(nodes[0].children[0].children[0].active).toBe(true);
    expect(nodes[1].active).toBe(false);
  });

  it('renders rows with depth, labels, selection, and folds children in the outline only', () => {
    const nodes = buildOutline(sample(), decor);
    const html = outlineHtml(nodes, { folded: new Set(), selected: 'coder/edit' });
    const tree = document.createElement('div');
    tree.innerHTML = html;
    const rows = [...tree.querySelectorAll<HTMLElement>('.outline-row')];
    expect(rows.map((r) => r.dataset.key)).toEqual(['coder', 'coder/edit', 'coder/edit#2', 'researcher']);
    expect(rows.map(depthOf)).toEqual([0, 1, 2, 0]);
    // The webview's CSP allows only the stylesheet: an inline style is dropped
    // silently, which is how the indentation once vanished.
    expect(html).not.toContain('style=');
    expect(rows[1].classList.contains('selected')).toBe(true);
    expect(rows[1].textContent).toContain('edit');
    expect(rows[1].textContent).toContain('3 / 5');

    const folded = document.createElement('div');
    folded.innerHTML = outlineHtml(nodes, { folded: new Set(['coder']) });
    expect([...folded.querySelectorAll<HTMLElement>('.outline-row')].map((r) => r.dataset.key)).toEqual(['coder', 'researcher']);
    expect(folded.querySelector('.outline-caret[data-fold="coder"]')!.textContent).toBe('▸');
  });

  it('lists the foldable keys for fold-all', () => {
    expect(outlineKeys(buildOutline(sample(), decor))).toEqual(['coder', 'coder/edit']);
  });

  it('puts the main agent at the root, with the delegations beneath it', () => {
    const root = sample();
    const tree = buildOutlineTree(root, decor, { label: 'Orchestrator', tally: '3' });
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({ key: OUTLINE_ROOT_KEY, label: 'Orchestrator', tally: '3' });
    expect(tree[0].children.map((n) => n.key)).toEqual(['coder', 'researcher']);
    // Nothing at the root level is streaming here; only a box is.
    expect(tree[0].active).toBe(false);

    const streaming = document.createElement('div');
    streaming.className = 'entry entry-assistant';
    streaming.innerHTML = '<span class="streaming"></span>';
    root.appendChild(streaming);
    expect(buildOutlineTree(root, decor, { label: 'Orchestrator', tally: '4' })[0].active).toBe(true);

    const html = outlineHtml(tree, { folded: new Set() });
    const rows = document.createElement('div');
    rows.innerHTML = html;
    expect([...rows.querySelectorAll<HTMLElement>('.outline-row')].map((r) => [r.dataset.key, depthOf(r)])).toEqual([
      [OUTLINE_ROOT_KEY, 0], ['coder', 1], ['coder/edit', 2], ['coder/edit#2', 3], ['researcher', 1],
    ]);
  });

  it('a session with no delegations still lists the main agent', () => {
    const root = document.createElement('main');
    root.innerHTML = '<div class="entry entry-user"></div>';
    const tree = buildOutlineTree(root, decor, { label: 'Chat', tally: '1' });
    expect(tree[0].children).toEqual([]);
    expect(outlineHtml(tree, { folded: new Set() })).toContain('Chat');
  });

  it('escapes labels', () => {
    const root = document.createElement('main');
    root.append(box('x', ''));
    const html = outlineHtml(buildOutline(root, { labelOf: () => '<b>evil</b>', tallyOf: () => '' }), { folded: new Set() });
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });
});
