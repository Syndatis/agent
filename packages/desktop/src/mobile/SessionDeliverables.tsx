/**
 * What a session's working directory has published for the user
 * (`deliverable_publish`), for the Info tab: the phone's counterpart of the
 * desktop chat header's Deliverables button. A folder at the top (a page with
 * its assets) is one row, linked by its index.html.
 */
import React, { useEffect, useState } from 'react';

import { deliverableUrl, listDeliverables, type DeliverableEntry } from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { errorText } from '../lib/error-text';
import { externalLinkClick } from '../lib/open-external';

import styles from './mobile.module.css';

interface Row { name: string; entry: DeliverableEntry; url: string }

/** One row per top-level name: a file, or a folder linked by its index.html (else its newest file). */
export function deliverableRows(entries: DeliverableEntry[]): Array<{ name: string; entry: DeliverableEntry }> {
  const byTop = new Map<string, DeliverableEntry>();
  for (const e of entries) {
    const top = e.path.split('/')[0];
    const held = byTop.get(top);
    const isIndex = e.path === `${top}/index.html`;
    if (!held || (isIndex && held.path !== `${top}/index.html`)) byTop.set(top, e);
  }
  return [...byTop].map(([name, entry]) => ({ name: entry.path === name ? name : `${name}/`, entry }));
}

export const SessionDeliverables: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setRows(null);
    setError('');
    listDeliverables(sessionId)
      .then(async (list) => {
        const resolved = await Promise.all(deliverableRows(list.entries).map(async (r) => ({ ...r, url: await deliverableUrl(r.entry.href) })));
        if (alive) setRows(resolved);
      })
      .catch((err: unknown) => { if (alive) setError(errorText(err)); });
    return () => { alive = false; };
  }, [sessionId]);

  // A session without a working directory has nothing to publish; say nothing then.
  if (error) return null;
  return (
    <section className={styles.deliverables} aria-label="Deliverables" data-testid="m-deliverables">
      <h3>Deliverables{rows?.length ? ` (${rows.length})` : ''}</h3>
      {!rows && <p className={styles.deliverablesNote}>Loading…</p>}
      {rows?.length === 0 && <p className={styles.deliverablesNote}>Nothing published yet.</p>}
      {rows && rows.length > 0 && (
        <ul>
          {rows.map((r) => (
            <li key={r.name}>
              <a href={r.url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick}>{r.name}</a>
              <time dateTime={r.entry.modified}>{relativeTime(r.entry.modified)}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

export default SessionDeliverables;
