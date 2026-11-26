import { describe, expect, it } from 'vitest';

import { isDeliverableSort, sortDeliverables } from '../../src/index.js';

const rows = [
  { path: 'report-10.md', modified: '2026-11-02T10:00:00Z', size: 10 },
  { path: 'Notes.md', modified: '2026-11-03T10:00:00Z', size: 300 },
  { path: 'report-2.md', modified: 'not a date', size: 300 },
];

describe('sortDeliverables', () => {
  it('orders by time, name (natural, case-blind) and size, ties keeping their order', () => {
    expect(sortDeliverables(rows, 'newest').map((r) => r.path)).toEqual(['Notes.md', 'report-10.md', 'report-2.md']);
    expect(sortDeliverables(rows, 'oldest').map((r) => r.path)).toEqual(['report-2.md', 'report-10.md', 'Notes.md']);
    expect(sortDeliverables(rows, 'name').map((r) => r.path)).toEqual(['Notes.md', 'report-2.md', 'report-10.md']);
    expect(sortDeliverables(rows, 'name-desc').map((r) => r.path)).toEqual(['report-10.md', 'report-2.md', 'Notes.md']);
    expect(sortDeliverables(rows, 'largest').map((r) => r.path)).toEqual(['Notes.md', 'report-2.md', 'report-10.md']);
    expect(rows[0].path).toBe('report-10.md');
  });

  it('knows its own sort names', () => {
    expect(isDeliverableSort('largest')).toBe(true);
    expect(isDeliverableSort('biggest')).toBe(false);
  });
});
