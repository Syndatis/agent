/**
 * @vitest-environment jsdom
 *
 * The one set of comparators and the filter every deliverables list uses,
 * and the sort each surface remembers.
 */
import { afterEach, describe, expect, test } from 'vitest';

import {
  arrangeDeliverables,
  DEFAULT_DELIVERABLE_SORT,
  deliverableSortKey,
  DELIVERABLE_SORTS,
  filterDeliverables,
  noMatchesText,
  readDeliverableSort,
  sortDeliverables,
  writeDeliverableSort,
} from '../../src/lib/deliverable-sort';

const item = (path: string, modified: string, size = 10) => ({ path, modified, size });

const items = [
  item('report-10.html', '2026-11-03T10:00:00Z', 300),
  item('Notes.md', '2026-11-05T10:00:00Z', 20),
  item('report-2.html', '2026-11-01T10:00:00Z', 300),
  item('bench/summary.csv', '2026-11-04T10:00:00Z', 5000),
];

const paths = (list: Array<{ path: string }>) => list.map((i) => i.path);

afterEach(() => localStorage.clear());

describe('sortDeliverables', () => {
  test('newest first, oldest first', () => {
    expect(paths(sortDeliverables(items, 'newest'))).toEqual(['Notes.md', 'bench/summary.csv', 'report-10.html', 'report-2.html']);
    expect(paths(sortDeliverables(items, 'oldest'))).toEqual(['report-2.html', 'report-10.html', 'bench/summary.csv', 'Notes.md']);
  });

  test('by name: natural order, case ignored, either way round', () => {
    expect(paths(sortDeliverables(items, 'name'))).toEqual(['bench/summary.csv', 'Notes.md', 'report-2.html', 'report-10.html']);
    expect(paths(sortDeliverables(items, 'name-desc'))).toEqual(['report-10.html', 'report-2.html', 'Notes.md', 'bench/summary.csv']);
  });

  test('largest first, the newer of two the same size first', () => {
    expect(paths(sortDeliverables(items, 'largest'))).toEqual(['bench/summary.csv', 'report-10.html', 'report-2.html', 'Notes.md']);
  });

  test('ties keep the order they came in; a date that does not parse is the oldest', () => {
    const same = [item('b', '2026-11-01T00:00:00Z'), item('a', '2026-11-01T00:00:00Z'), item('c', 'not a date')];
    expect(paths(sortDeliverables(same, 'newest'))).toEqual(['b', 'a', 'c']);
    expect(paths(sortDeliverables(same, 'oldest'))).toEqual(['c', 'b', 'a']);
  });

  test('returns a copy and leaves the input alone', () => {
    const before = paths(items);
    expect(sortDeliverables(items, 'name')).not.toBe(items);
    expect(paths(items)).toEqual(before);
  });
});

describe('filterDeliverables', () => {
  test('keeps rows containing every word, ignoring case', () => {
    expect(paths(filterDeliverables(items, 'REPORT'))).toEqual(['report-10.html', 'report-2.html']);
    expect(paths(filterDeliverables(items, 'report 2.'))).toEqual(['report-2.html']);
    expect(paths(filterDeliverables(items, 'bench/'))).toEqual(['bench/summary.csv']);
    expect(filterDeliverables(items, 'nothing like it')).toEqual([]);
  });

  test('an empty or blank query keeps everything', () => {
    expect(filterDeliverables(items, '')).toHaveLength(4);
    expect(filterDeliverables(items, '   ')).toHaveLength(4);
  });

  test('a list can search more than the path', () => {
    const tagged = items.map((i, n) => ({ ...i, project: n === 1 ? 'Combat' : 'Engine' }));
    expect(paths(filterDeliverables(tagged, 'combat', (i) => `${i.path} ${i.project}`))).toEqual(['Notes.md']);
  });
});

test('arrangeDeliverables filters, then sorts', () => {
  expect(paths(arrangeDeliverables(items, { sort: 'oldest', query: 'html' }))).toEqual(['report-2.html', 'report-10.html']);
});

test('noMatchesText quotes the query', () => {
  expect(noMatchesText('  plan ')).toBe('No deliverables match “plan”.');
});

describe('the remembered sort', () => {
  test('each surface has its own key; newest first until one is chosen', () => {
    expect(deliverableSortKey('recent')).toBe('syndatis.deliverables.recent.sort');
    expect(readDeliverableSort('recent')).toBe(DEFAULT_DELIVERABLE_SORT);
    writeDeliverableSort('recent', 'name');
    expect(localStorage.getItem('syndatis.deliverables.recent.sort')).toBe('name');
    expect(readDeliverableSort('recent')).toBe('name');
    expect(readDeliverableSort('folder')).toBe('newest');
  });

  test('a stored value that is no sort reads as the default', () => {
    localStorage.setItem('syndatis.deliverables.session.sort', 'by-colour');
    expect(readDeliverableSort('session')).toBe('newest');
  });

  test('every sort has a label', () => {
    expect(DELIVERABLE_SORTS.map((s) => s.value)).toEqual(['newest', 'oldest', 'name', 'name-desc', 'largest']);
    expect(DELIVERABLE_SORTS.every((s) => s.label.length > 0)).toBe(true);
  });
});
