/**
 * The Knowledge view's scope → type → topic → entry rows.
 *
 * Two of these assertions are about honesty rather than layout. An engine that
 * cannot be reached must produce a row carrying its own explanation, because
 * an empty tree says "your knowledge base is empty" — a claim we are in no
 * position to make and one the user cannot tell from the truth. And a conflict
 * or an orphaned scope has to stay visible on the row itself: they are the
 * only two states here that the user owes an action on, and nothing else in
 * the UI will bring them up.
 */
import { describe, expect, it } from 'vitest';

import type { KnowledgeEntry, KnowledgeScopeSummary, KnowledgeTopic } from '../../src/api/types';
import {
  buildEntryRows,
  buildScopeRows,
  buildTopicRows,
  buildTypeRows,
  entryDescription,
  entryIcon,
  entryLabel,
  scopeDescription,
  scopeLabel,
  topicDescription,
  topicLabel,
  topicPath,
  typeDescription,
  type EntryRow,
  type NoticeRow,
  type ScopeRow,
  type TopicRow,
  type TypeRow,
} from '../../src/views/knowledge-grouping';

function scope(over: Partial<KnowledgeScopeSummary> = {}): KnowledgeScopeSummary {
  return {
    scope: 'global',
    name: 'Global',
    entries: 3,
    conflicts: 0,
    updatedAt: '2026-02-01T00:00:00.000Z',
    orphaned: false,
    ...over,
  };
}

function topic(over: Partial<KnowledgeTopic> = {}): KnowledgeTopic {
  return {
    type: 'library',
    subtype: 'ml',
    topic: 'ggml',
    count: 4,
    conflicts: 0,
    updatedAt: '2026-02-01T00:00:00.000Z',
    ...over,
  };
}

function entry(id: string, over: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    id,
    scope: 'global',
    type: 'library',
    subtype: 'ml',
    topic: 'ggml',
    title: `Entry ${id}`,
    content: 'The claim.',
    confidence: 'verified',
    status: 'active',
    tags: [],
    version: 1,
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
    ...over,
  };
}

const notices = (rows: Array<{ kind: string }>): NoticeRow[] =>
  rows.filter((r): r is NoticeRow => r.kind === 'notice');

describe('buildScopeRows', () => {
  it('renders the engine’s own message as a row when the base is unreachable', () => {
    const rows = buildScopeRows(
      { available: false, error: 'Knowledge base unavailable: grizabella-mcp is not on PATH.' },
      { items: [] },
    );

    expect(rows).toHaveLength(1);
    expect(notices(rows)[0].message).toContain('grizabella-mcp is not on PATH');
    // The distinction the whole view rests on: not "nothing on file".
    expect(notices(rows)[0].detail).toContain('not an empty base');
  });

  it('says so when the engine is down without giving a reason', () => {
    const rows = buildScopeRows({ available: false }, { items: [] });
    expect(notices(rows)[0].message).toBe('The knowledge base is not available.');
  });

  it('distinguishes a failed scope listing from an empty base', () => {
    const failed = buildScopeRows({ available: true }, { items: [], error: 'HTTP 500' });
    expect(notices(failed)[0].message).toContain('Could not list the knowledge scopes: HTTP 500');

    const empty = buildScopeRows({ available: true }, { items: [] });
    expect(notices(empty)[0].message).toBe('Nothing is on file yet.');
  });

  it('puts Global first, then scopes by name', () => {
    const rows = buildScopeRows({ available: true }, {
      items: [
        scope({ scope: 'task', scopeId: 'rpg:combat', name: 'My RPG Engine / Combat' }),
        scope({ scope: 'project', scopeId: 'atlas', name: 'Atlas' }),
        scope(),
      ],
    }) as ScopeRow[];

    expect(rows.map((r) => r.label)).toEqual(['Global', 'Atlas', 'My RPG Engine / Combat']);
    expect(rows.map((r) => r.key)).toEqual([
      'scope:global',
      'scope:project:atlas',
      'scope:task:rpg:combat',
    ]);
  });

  it('falls back to the scope id when the server could not name the scope', () => {
    // A project deleted out from under its entries is exactly the case, and
    // the id is the only handle left for finding what the entries were about.
    expect(scopeLabel(scope({ scope: 'project', scopeId: 'atlas', name: '' }))).toBe('atlas');
    expect(scopeLabel(scope({ scope: 'project', scopeId: '', name: '' }))).toBe('Project');
  });
});

describe('scope row states', () => {
  it('counts entries, and names conflicts before housekeeping', () => {
    expect(scopeDescription(scope({ entries: 1, conflicts: 0 }))).toBe('1 entry');
    expect(scopeDescription(scope({ entries: 12, conflicts: 2, orphaned: true }))).toBe(
      '12 entries · 2 conflicts · orphaned',
    );
    expect(scopeDescription(scope({ entries: 12, conflicts: 1 }))).toBe('12 entries · 1 conflict');
    // Clusters the nightly sweep found, awaiting the weekly consolidation pass.
    expect(scopeDescription(scope({ entries: 12, conflicts: 1, duplicates: 3, orphaned: true }))).toBe(
      '12 entries · 1 conflict · 3 near-duplicates · orphaned',
    );
  });

  it('marks an orphaned scope on the row, not only in the tooltip', () => {
    const [row] = buildScopeRows({ available: true }, {
      items: [scope({ scope: 'project', scopeId: 'gone', name: 'gone', orphaned: true })],
    }) as ScopeRow[];

    expect(row.description).toContain('orphaned');
    expect(row.icon.icon).toBe('unlink');
  });

  it('gives a conflict-carrying scope the warning icon, orphaned or not', () => {
    const [row] = buildScopeRows({ available: true }, {
      items: [scope({ conflicts: 3, orphaned: true })],
    }) as ScopeRow[];

    expect(row.icon).toEqual({ icon: 'warning', color: 'charts.yellow' });
    expect(row.description).toBe('3 entries · 3 conflicts · orphaned');
  });
});

describe('buildTypeRows', () => {
  it('groups a scope\'s topics by type: conflicts first, claims before records and logs', () => {
    const rows = buildTypeRows('scope:global', {
      items: [
        topic({ type: 'record', subtype: 'general', topic: 'bench-results', count: 5 }),
        topic({ type: 'tool', subtype: 'general', topic: 'cmake', count: 2 }),
        topic({ type: 'library', subtype: 'general', topic: 'ggml', count: 4 }),
        topic({ type: 'library', subtype: 'general', topic: 'd3', count: 1 }),
        topic({ type: 'activity-log', subtype: 'alpha', topic: 'alpha:default', count: 9 }),
        topic({ type: 'project', subtype: 'general', topic: 'alpha', count: 3, conflicts: 1 }),
      ],
    }) as TypeRow[];

    expect(rows.map((r) => r.label)).toEqual(['project', 'library', 'tool', 'activity-log', 'record']);
    expect(rows[0].icon).toEqual({ icon: 'warning', color: 'charts.yellow' });
    expect(rows[1]).toMatchObject({ key: 'scope:global/type:library', description: '2 topics · 5 entries', icon: { icon: 'library' } });
    expect(rows[1].topics.map((t) => t.topic)).toEqual(['ggml', 'd3']);
  });

  it('reports a failed or empty listing as a row', () => {
    expect(notices(buildTypeRows('s', { items: [], error: 'HTTP 503' }))[0].message).toContain('Could not list topics: HTTP 503');
    expect(notices(buildTypeRows('s', { items: [] }))[0].message).toBe('No topics in this scope.');
  });

  it('counts topics, entries and conflicts', () => {
    expect(typeDescription([topic({ count: 1 })])).toBe('1 topic · 1 entry');
    expect(typeDescription([topic({ count: 2, conflicts: 1 }), topic({ topic: 'd3', count: 3 })])).toBe('2 topics · 5 entries · 1 conflict');
  });
});

describe('buildTopicRows', () => {
  it('labels a topic by name under its type, keeping a subtype only where it says something', () => {
    const rows = buildTopicRows('scope:global/type:library', {
      items: [
        topic({ topic: 'llama.cpp', subtype: 'general' }),
        topic({ conflicts: 1 }),
      ],
    }) as TopicRow[];

    expect(rows.map((r) => r.label)).toEqual(['ml/ggml', 'llama.cpp']);
    expect(rows[0].icon.icon).toBe('warning');
    expect(rows[0].key).toBe('scope:global/type:library/topic:library/ml/ggml');
    expect(rows[1].key).toBe('scope:global/type:library/topic:library/llama.cpp');
    expect(topicLabel({ subtype: 'general', topic: 'ggml' })).toBe('ggml');
  });

  it('lists exactly the topics it was given, with no scope caveat', () => {
    // The topic route narrows by scope id, so a project's branch is really
    // its own. It used to be filtered by scope KIND, which made every
    // project's branch the union of them all and needed a warning row.
    const rows = buildTopicRows('scope:project:atlas', { items: [topic()] });
    expect(notices(rows)).toHaveLength(0);
    expect(rows).toHaveLength(1);
  });

  it('reports a failed topic listing rather than an empty branch', () => {
    const rows = buildTopicRows('scope:global', { items: [], error: 'HTTP 503' });
    expect(notices(rows)[0].message).toContain('Could not list topics: HTTP 503');
  });

  it('counts live entries and names conflicts', () => {
    expect(topicDescription(topic({ count: 1 }))).toBe('1 entry');
    expect(topicDescription(topic({ count: 4, conflicts: 2 }))).toBe('4 entries · 2 conflicts');
  });

  it('drops empty and general subtypes from a path', () => {
    expect(topicPath({ type: 'library', subtype: '', topic: 'ggml' })).toBe('library/ggml');
    expect(topicPath({ type: 'library', subtype: 'general', topic: 'ggml' })).toBe('library/ggml');
    expect(topicPath({ type: 'activity-log', subtype: 'alpha', topic: 'alpha:default' })).toBe('activity-log/alpha/alpha:default');
  });
});

describe('buildEntryRows', () => {
  it('orders conflicts first, then live entries newest-first, then history', () => {
    const rows = buildEntryRows('t', {
      items: [
        entry('old', { status: 'superseded', updatedAt: '2026-03-01T00:00:00.000Z' }),
        entry('new', { updatedAt: '2026-02-02T00:00:00.000Z' }),
        entry('older-live', { updatedAt: '2026-01-01T00:00:00.000Z' }),
        entry('clash', { status: 'conflict', updatedAt: '2025-01-01T00:00:00.000Z' }),
      ],
    }) as EntryRow[];

    // The superseded row is the most recently written of the four and still
    // sorts last: history above a current claim reads as the current claim.
    expect(rows.map((r) => r.entry.id)).toEqual(['clash', 'new', 'older-live', 'old']);
  });

  it('shows confidence and version, and shouts about a conflict', () => {
    expect(entryDescription(entry('a'))).toBe('verified · v1');
    expect(entryDescription(entry('a', { confidence: 'likely', version: 3 }))).toBe('likely · v3');
    expect(entryDescription(entry('a', { status: 'conflict', version: 2 }))).toBe(
      'CONFLICT · verified · v2',
    );
    expect(entryDescription(entry('a', { status: 'superseded' }))).toBe(
      'superseded · verified · v1',
    );
  });

  it('gives a conflict entry its own icon and colour', () => {
    expect(entryIcon(entry('a', { status: 'conflict' }))).toEqual({
      icon: 'warning',
      color: 'charts.yellow',
    });
    expect(entryIcon(entry('a', { status: 'superseded' })).color).toBe('disabledForeground');
    expect(entryIcon(entry('a', { confidence: 'unverified' })).color).toBeUndefined();
  });

  it('falls back to the filing path for an entry recorded without a title', () => {
    expect(entryLabel(entry('a', { title: '   ' }))).toBe('library/ml/ggml');
  });

  it('keys an entry under its parent, so one id can appear in two branches', () => {
    const [row] = buildEntryRows('scope:global/topic:library/ml/ggml', {
      items: [entry('abc')],
    }) as EntryRow[];
    expect(row.key).toBe('scope:global/topic:library/ml/ggml/abc');
  });

  it('reports a failed entry listing rather than an empty topic', () => {
    const rows = buildEntryRows('t', { items: [], error: 'Failed to reach Syndatis server' });
    expect(notices(rows)[0].message).toContain('Could not list entries');
  });
});
