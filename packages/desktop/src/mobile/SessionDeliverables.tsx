/**
 * What a session's working directory has published for the user
 * (`deliverable_publish`), for the Info tab: the phone's counterpart of the
 * desktop chat header's Deliverables button. A folder at the top (a page with
 * its assets) is one row, linked by its index.html. Rows can be filtered by
 * name and sorted (newest first unless the user picked another order here).
 */
import React, { useEffect, useMemo, useState } from 'react';

import DeliverableListControls from '../components/DeliverableListControls';
import { useDeliverableSort } from '../hooks/useDeliverableSort';
import { deliverableUrl, listDeliverables, type DeliverableEntry } from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { arrangeDeliverables, noMatchesText } from '../lib/deliverable-sort';
import { errorText } from '../lib/error-text';
import { externalLinkClick } from '../lib/open-external';

import styles from './mobile.module.css';

/**
 * One row per top-level name: a file, or a folder linked by its index.html
 * (else its newest file). `path` is the name shown; a folder's `modified` and
 * `size` are its newest change and its total, so it sorts as a whole.
 */
export interface DeliverableRow { name: string; path: string; modified: string; size: number; entry: DeliverableEntry }

export function deliverableRows(entries: DeliverableEntry[]): DeliverableRow[] {
  const byTop = new Map<string, { entry: DeliverableEntry; modified: string; size: number }>();
  for (const e of entries) {
    const top = e.path.split('/')[0];
    const held = byTop.get(top);
    if (!held) {
      byTop.set(top, { entry: e, modified: e.modified, size: e.size });
      continue;
    }
    if (e.path === `${top}/index.html` && held.entry.path !== `${top}/index.html`) held.entry = e;
    if (Date.parse(e.modified) > Date.parse(held.modified)) held.modified = e.modified;
    held.size += e.size;
  }
  return [...byTop].map(([top, held]) => {
    const name = held.entry.path === top ? top : `${top}/`;
    return { name, path: name, modified: held.modified, size: held.size, entry: held.entry };
  });
}

type Row = DeliverableRow & { url: string };

export const SessionDeliverables: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState('');
  const [sort, setSort] = useDeliverableSort('session');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let alive = true;
    setRows(null);
    setError('');
    setQuery('');
    listDeliverables(sessionId)
      .then(async (list) => {
        const resolved = await Promise.all(deliverableRows(list.entries).map(async (r) => ({ ...r, url: await deliverableUrl(r.entry.href) })));
        if (alive) setRows(resolved);
      })
      .catch((err: unknown) => { if (alive) setError(errorText(err)); });
    return () => { alive = false; };
  }, [sessionId]);

  const shown = useMemo(() => (rows ? arrangeDeliverables(rows, { sort, query }) : []), [rows, sort, query]);

  // A session without a working directory has nothing to publish; say nothing then.
  if (error) return null;
  return (
    <section className={styles.deliverables} aria-label="Deliverables" data-testid="m-deliverables">
      <h3>Deliverables{rows?.length ? ` (${rows.length})` : ''}</h3>
      {!rows && <p className={styles.deliverablesNote}>Loading…</p>}
      {rows?.length === 0 && <p className={styles.deliverablesNote}>Nothing published yet.</p>}
      {rows && (rows.length > 1 || query.trim() !== '') && (
        <DeliverableListControls sort={sort} onSortChange={setSort} query={query} onQueryChange={setQuery} shown={shown.length} total={rows.length} />
      )}
      {rows && rows.length > 0 && shown.length === 0 && <p className={styles.deliverablesNote}>{noMatchesText(query)}</p>}
      {shown.length > 0 && (
        <ul>
          {shown.map((r) => (
            <li key={r.name}>
              <a href={r.url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick}>{r.name}</a>
              <time dateTime={r.modified}>{relativeTime(r.modified)}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

export default SessionDeliverables;
