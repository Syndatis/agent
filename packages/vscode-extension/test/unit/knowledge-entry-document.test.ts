/**
 * The read-only page one knowledge entry is shown on.
 *
 * The conflict note is the point of most of these: an entry in that state is
 * a question addressed to the user, and a page that files it away with the
 * other metadata is how it stays unanswered. The rest pin the escaping — the
 * content is written by an agent, and an entry that quoted some HTML at us
 * must not be able to introduce markup of its own.
 */
import { describe, expect, it } from 'vitest';

import type { KnowledgeEntry, KnowledgeRelations } from '../../src/api/types';
import { renderKnowledgeEntry } from '../../src/webview/knowledge-entry';

function entry(over: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    id: 'kb-1',
    scope: 'global',
    type: 'library',
    subtype: 'ml',
    topic: 'ggml',
    title: 'ggml allocates tensors from a single arena',
    content: 'The allocator takes **one** buffer up front.',
    evidence: 'Read `ggml-alloc.c` at 0.9.4.',
    confidence: 'verified',
    status: 'active',
    tags: ['allocator'],
    origin: 'code-researcher',
    version: 2,
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-02T00:00:00.000Z',
    ...over,
  };
}

const noRelations: KnowledgeRelations = { supersededBy: [], supersedes: [], conflictsWith: [] };

describe('renderKnowledgeEntry', () => {
  it('shows the claim, the evidence, the path and the metadata badges', () => {
    const html = renderKnowledgeEntry({ entry: entry(), relations: noRelations });

    expect(html).toContain('<code>library/ml/ggml</code>');
    // What agents file now carries no subtype worth showing.
    expect(renderKnowledgeEntry({ entry: entry({ subtype: 'general' }), relations: noRelations })).toContain('<code>library/ggml</code>');
    expect(html).toContain('<strong>one</strong>');
    expect(html).toContain('<h2>Evidence</h2>');
    expect(html).toContain('kb-confidence-verified');
    expect(html).toContain('>v2<');
    expect(html).toContain('code-researcher');
    expect(html).toContain('allocator');
  });

  it('names the project or task a scoped entry belongs to', () => {
    const html = renderKnowledgeEntry({
      entry: entry({ scope: 'project', scopeId: 'my-rpg-engine' }),
      relations: noRelations,
    });
    expect(html).toContain('project: my-rpg-engine');
  });

  it('puts the conflict note in a banner ahead of the claim', () => {
    const html = renderKnowledgeEntry({
      entry: entry({
        status: 'conflict',
        conflictNote: 'One entry says 0.9.4 kept the arena; another says it was removed.',
      }),
      relations: { ...noRelations, conflictsWith: ['kb-a', 'kb-b'] },
    });

    expect(html).toContain('Unresolved conflict');
    expect(html).toContain('One entry says 0.9.4 kept the arena');
    // Ahead of the claim, because the decision is what the page is for.
    expect(html.indexOf('kb-conflict')).toBeLessThan(html.indexOf('<h2>Claim</h2>'));
    expect(html).toContain('Holds these positions in conflict');
  });

  it('still banners a conflict entry that carries no note', () => {
    const html = renderKnowledgeEntry({
      entry: entry({ status: 'conflict' }),
      relations: noRelations,
    });
    expect(html).toContain('kb-conflict');
    expect(html).toContain('No note was recorded');
  });

  it('leaves the banner out of an ordinary entry', () => {
    expect(renderKnowledgeEntry({ entry: entry(), relations: noRelations })).not.toContain(
      'kb-conflict',
    );
  });

  it('titles a relation when it could be resolved, and shows the bare id when not', () => {
    const html = renderKnowledgeEntry({
      entry: entry({ status: 'superseded', supersededBy: 'kb-2' }),
      relations: { supersededBy: ['kb-2'], supersedes: ['kb-0'], conflictsWith: [] },
      relatedTitles: { 'kb-2': 'The arena was removed in 0.9.5' },
    });

    expect(html).toContain('The arena was removed in 0.9.5');
    expect(html).toContain('<code>kb-0</code>');
  });

  it('escapes markup an agent recorded rather than letting it into the DOM', () => {
    const html = renderKnowledgeEntry({
      entry: entry({
        title: '<img src=x onerror=alert(1)>',
        content: 'Call <script>steal()</script> never.',
      }),
      relations: noRelations,
    });

    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img');
  });
});
