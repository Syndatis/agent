// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { revealGroup, setAllCollapsed, setGroupCollapsed, setSubtreeCollapsed } from '../../src/webview/session/groups';

function box(key: string, ...children: HTMLElement[]): HTMLElement {
  const el = document.createElement('div');
  el.className = 'group';
  el.dataset.key = key;
  el.innerHTML = `<div class="group-header" data-group-key="${key}"></div><div class="group-body"></div>`;
  el.querySelector('.group-body')!.append(...children);
  return el;
}

function transcript(): { root: HTMLElement; byKey: (k: string) => HTMLElement } {
  const root = document.createElement('main');
  root.append(
    box('coder', box('coder/edit', box('coder/edit#1')), box('coder/review')),
    box('researcher'),
  );
  return { root, byKey: (k) => root.querySelector<HTMLElement>(`.group[data-key="${k}"]`)! };
}

describe('group collapse controls', () => {
  it('collapses one box and remembers its key', () => {
    const { byKey } = transcript();
    const keys = new Set<string>();
    setGroupCollapsed(byKey('coder'), true, keys);
    expect(byKey('coder').classList.contains('collapsed')).toBe(true);
    expect(byKey('coder/edit').classList.contains('collapsed')).toBe(false);
    expect([...keys]).toEqual(['coder']);
    setGroupCollapsed(byKey('coder'), false, keys);
    expect(keys.size).toBe(0);
  });

  it("a box's collapse-all folds it and everything inside, and nothing beside it", () => {
    const { byKey } = transcript();
    const keys = new Set<string>();
    setSubtreeCollapsed(byKey('coder'), true, keys);
    expect([...keys].sort()).toEqual(['coder', 'coder/edit', 'coder/edit#1', 'coder/review']);
    expect(byKey('researcher').classList.contains('collapsed')).toBe(false);
    setSubtreeCollapsed(byKey('coder'), false, keys);
    expect(keys.size).toBe(0);
  });

  it('the chat-wide collapse-all folds every box', () => {
    const { root, byKey } = transcript();
    const keys = new Set<string>();
    setAllCollapsed(root, true, keys);
    expect(keys.size).toBe(5);
    expect(byKey('researcher').classList.contains('collapsed')).toBe(true);
    setAllCollapsed(root, false, keys);
    expect(keys.size).toBe(0);
    expect(root.querySelectorAll('.group.collapsed').length).toBe(0);
  });

  it('revealing a nested box opens the boxes above it, not its siblings', () => {
    const { root, byKey } = transcript();
    const keys = new Set<string>();
    setAllCollapsed(root, true, keys);
    revealGroup(byKey('coder/edit#1'), keys);
    expect(byKey('coder').classList.contains('collapsed')).toBe(false);
    expect(byKey('coder/edit').classList.contains('collapsed')).toBe(false);
    expect(byKey('coder/edit#1').classList.contains('collapsed')).toBe(false);
    expect(byKey('coder/review').classList.contains('collapsed')).toBe(true);
    expect(byKey('researcher').classList.contains('collapsed')).toBe(true);
  });
});
