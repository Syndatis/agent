import { describe, expect, test } from 'vitest';

import {
  buildSessionTree,
  countDescendants,
  type SessionTreeItem,
} from '../../src/lib/session-tree';

const item = (id: string, parentSessionId?: string): SessionTreeItem => ({ id, parentSessionId });

describe('buildSessionTree', () => {
  test('roots are preserved in input order, unsorted', () => {
    const tree = buildSessionTree([item('c'), item('a'), item('b')]);
    expect(tree.map((n) => n.item.id)).toEqual(['c', 'a', 'b']);
    expect(tree.every((n) => n.children.length === 0)).toBe(true);
  });

  test('a child nests under its parent', () => {
    const tree = buildSessionTree([item('root'), item('child', 'root')]);
    expect(tree.map((n) => n.item.id)).toEqual(['root']);
    expect(tree[0].children.map((n) => n.item.id)).toEqual(['child']);
  });

  test('children keep input order', () => {
    const tree = buildSessionTree([item('r'), item('b', 'r'), item('a', 'r')]);
    expect(tree[0].children.map((n) => n.item.id)).toEqual(['b', 'a']);
  });

  test('an orphan whose parent is absent from the input becomes a root', () => {
    const tree = buildSessionTree([item('child', 'missing-parent')]);
    expect(tree.map((n) => n.item.id)).toEqual(['child']);
  });

  test('a blank parent is a root', () => {
    const tree = buildSessionTree([item('a', ''), item('b', undefined)]);
    expect(tree.map((n) => n.item.id)).toEqual(['a', 'b']);
  });

  test('a self-parent becomes a root (not its own child)', () => {
    const tree = buildSessionTree([item('x', 'x')]);
    expect(tree.map((n) => n.item.id)).toEqual(['x']);
    expect(tree[0].children).toEqual([]);
  });

  test('a cycle does not hang and every node still appears as a root', () => {
    // a -> b -> a, plus c -> a (a chain whose ancestry loops).
    const tree = buildSessionTree([item('a', 'b'), item('b', 'a'), item('c', 'a')]);
    const ids = tree.map((n) => n.item.id).sort();
    // The mutual a<->b cycle promotes both to roots; c's ancestry also loops
    // (c -> a -> b -> a …), so it promotes too rather than recursing forever.
    expect(ids).toEqual(['a', 'b', 'c']);
    // Nothing is dropped: the flattened set equals the input set.
    const flat = (nodes: ReturnType<typeof buildSessionTree>): string[] =>
      nodes.flatMap((n) => [n.item.id, ...flat(n.children)]);
    expect(flat(tree).sort()).toEqual(['a', 'b', 'c']);
  });

  test('a three-node cycle terminates', () => {
    const tree = buildSessionTree([item('a', 'c'), item('b', 'a'), item('c', 'b')]);
    const flat = (nodes: ReturnType<typeof buildSessionTree>): string[] =>
      nodes.flatMap((n) => [n.item.id, ...flat(n.children)]);
    expect(flat(tree).sort()).toEqual(['a', 'b', 'c']);
  });

  test('countDescendants counts the whole subtree, not just direct children', () => {
    const tree = buildSessionTree([
      item('root'),
      item('a', 'root'),
      item('b', 'root'),
      item('a1', 'a'),
      item('a1a', 'a1'),
    ]);
    expect(countDescendants(tree[0])).toBe(4);
    const a = tree[0].children.find((n) => n.item.id === 'a')!;
    expect(countDescendants(a)).toBe(2);
    const b = tree[0].children.find((n) => n.item.id === 'b')!;
    expect(countDescendants(b)).toBe(0);
  });
});
