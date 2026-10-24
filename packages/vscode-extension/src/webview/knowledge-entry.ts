/**
 * One knowledge entry, rendered to static HTML.
 *
 * The content and the evidence are Markdown written by an agent, so they go
 * through the same renderer the transcript uses — everything is HTML-escaped
 * before any markup is introduced, and the only tags that reach the DOM are
 * the ones that renderer emits.
 *
 * No `vscode` import and no script: the document this produces is read-only,
 * which is why it can be built here and tested without an extension host.
 */
import type { KnowledgeEntry, KnowledgeRelations } from '../api/types';
import { topicPath } from '../views/knowledge-grouping';

import { escapeHtml, renderMarkdown } from './markdown';

export interface KnowledgeEntryView {
  entry: KnowledgeEntry;
  relations: KnowledgeRelations;
  /**
   * Titles of the related entries, by id, when they could be fetched. A bare
   * id is the fallback, not an error: a relation can point at an entry the
   * engine no longer returns, and losing the whole page over it would be
   * worse than showing the id.
   */
  relatedTitles?: Record<string, string>;
}

export function renderKnowledgeEntry(view: KnowledgeEntryView): string {
  const { entry, relations } = view;
  const path = topicPath(entry);

  return [
    '<article class="kb-entry">',
    '<header class="kb-header">',
    `<h1>${escapeHtml(entry.title || path)}</h1>`,
    `<p class="kb-path"><code>${escapeHtml(path)}</code></p>`,
    `<p class="kb-badges">${badges(entry)}</p>`,
    '</header>',
    // The conflict note leads the document rather than sitting with the other
    // metadata: it is the one thing on an entry that is addressed to the user
    // and waiting on a decision from them.
    conflictBanner(entry),
    section('Claim', renderMarkdown(entry.content)),
    entry.evidence ? section('Evidence', renderMarkdown(entry.evidence)) : '',
    entry.note ? section('Note', renderMarkdown(entry.note)) : '',
    tags(entry),
    facts(entry),
    relationSections(relations, view.relatedTitles ?? {}),
    '</article>',
  ]
    .filter(Boolean)
    .join('\n');
}

function badges(entry: KnowledgeEntry): string {
  const items = [
    { text: scopeText(entry), kind: 'scope' },
    { text: entry.confidence, kind: `confidence-${entry.confidence}` },
    { text: entry.status, kind: `status-${entry.status}` },
    { text: `v${entry.version}`, kind: 'version' },
  ];
  return items
    .map((b) => `<span class="kb-badge kb-${escapeHtml(b.kind)}">${escapeHtml(b.text)}</span>`)
    .join(' ');
}

function scopeText(entry: KnowledgeEntry): string {
  return entry.scope === 'global' ? 'global' : `${entry.scope}: ${entry.scopeId ?? 'unknown'}`;
}

function conflictBanner(entry: KnowledgeEntry): string {
  if (entry.status !== 'conflict') return '';
  const note = entry.conflictNote?.trim();
  return [
    '<div class="kb-conflict" role="alert">',
    '<h2>Unresolved conflict</h2>',
    '<p>Two positions on this subject that the evidence could not settle. ' +
      'Agents are shown this entry with a warning until someone decides.</p>',
    note
      ? `<div class="body">${renderMarkdown(note)}</div>`
      : '<p>No note was recorded about what the two positions are.</p>',
    '</div>',
  ].join('\n');
}

function section(title: string, html: string): string {
  if (!html) return '';
  return `<section class="kb-section"><h2>${escapeHtml(title)}</h2><div class="body">${html}</div></section>`;
}

function tags(entry: KnowledgeEntry): string {
  if (!entry.tags?.length) return '';
  const chips = entry.tags
    .map((tag) => `<span class="kb-tag">${escapeHtml(tag)}</span>`)
    .join(' ');
  return `<section class="kb-section"><h2>Tags</h2><p class="kb-tags">${chips}</p></section>`;
}

function facts(entry: KnowledgeEntry): string {
  const rows: Array<[string, string]> = [
    ['Recorded by', entry.origin ?? 'unknown'],
    // Provenance only — a directory is not a project, and an entry learned in
    // one is usually global.
    ...(entry.workingDirectory ? ([['Learned in', entry.workingDirectory]] as Array<[string, string]>) : []),
    ['Created', entry.createdAt],
    ['Updated', entry.updatedAt],
    ['Id', entry.id],
  ];
  const body = rows
    .map(([key, value]) => `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(value)}</td></tr>`)
    .join('');
  return `<section class="kb-section"><h2>Provenance</h2><table class="kb-facts">${body}</table></section>`;
}

function relationSections(relations: KnowledgeRelations, titles: Record<string, string>): string {
  const groups: Array<[string, string[]]> = [
    ['Superseded by', relations?.supersededBy ?? []],
    ['Supersedes', relations?.supersedes ?? []],
    ['Holds these positions in conflict', relations?.conflictsWith ?? []],
  ];
  const rendered = groups
    .filter(([, ids]) => ids.length > 0)
    .map(([label, ids]) => {
      const items = ids
        .map(
          (id) =>
            `<li>${escapeHtml(titles[id] ?? id)} <code>${escapeHtml(id)}</code></li>`,
        )
        .join('');
      return `<h3>${escapeHtml(label)}</h3><ul>${items}</ul>`;
    })
    .join('\n');
  if (!rendered) return '';
  return `<section class="kb-section kb-relations"><h2>History</h2>${rendered}</section>`;
}
