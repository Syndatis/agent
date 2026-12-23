import Check from '@mui/icons-material/Check';
import Download from '@mui/icons-material/Download';
import Link from '@mui/icons-material/Link';
import Refresh from '@mui/icons-material/Refresh';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useDeliverableSort } from '../hooks/useDeliverableSort';
import { deliverableUrl, listRecentDeliverables, type RecentDeliverable, type RecentDeliverables as RecentList } from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { arrangeDeliverables, DEFAULT_DELIVERABLE_SORT, noMatchesText } from '../lib/deliverable-sort';
import { saveFromLink } from '../lib/download';
import { errorText } from '../lib/error-text';
import { formatBytes } from '../lib/format';
import { externalLinkClick } from '../lib/open-external';

import ActionButton from './ActionButton';
import DeliverableListControls from './DeliverableListControls';
import styles from './RecentDeliverables.module.css';

interface Props {
  /** One project's deliverables; without it, every project's. */
  projectId?: string;
  limit?: number;
  title?: string;
  /** Names a row's project (the dashboard lists all of them). */
  projectName?: (id: string) => string;
}

const REFRESH_MS = 30_000;

/**
 * What the server lists at most (`RECENT_LIMIT` in deliverablesRoutes.ts).
 * Asked for once the list is sorted another way than newest first, filtered
 * or shown whole, so those cover more than the newest `limit`.
 */
const RECENT_MAX = 1000;

function icon(entry: RecentDeliverable): string {
  if (entry.isDir) return '🌐';
  const ext = entry.path.slice(entry.path.lastIndexOf('.') + 1).toLowerCase();
  if (ext === 'html' || ext === 'htm') return '🌐';
  if (ext === 'pdf') return '📕';
  if (ext === 'md' || ext === 'markdown' || ext === 'txt') return '📝';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext)) return '🖼️';
  if (['csv', 'tsv', 'xlsx', 'json'].includes(ext)) return '📊';
  return '📄';
}

const basename = (dir: string) => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;

/**
 * The files runs published for the user (`deliverable_publish`), across the
 * deliverables folders of every directory the project's chats ran in: newest
 * first unless sorted otherwise, filtered by name, project or directory. A
 * link opens without signing in.
 */
export default function RecentDeliverables({ projectId, limit = 20, title = 'Deliverables', projectName }: Props) {
  const [list, setList] = useState<RecentList | null>(null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const [sort, setSort] = useDeliverableSort('recent');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const seq = useRef(0);
  const alive = useRef(true);

  const filtering = query.trim() !== '';
  // The newest `limit` are all the default view needs; any other view is
  // taken from as many as the server lists.
  const wide = sort !== DEFAULT_DELIVERABLE_SORT || filtering || expanded;
  const fetchLimit = wide ? Math.max(limit, RECENT_MAX) : limit;

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await listRecentDeliverables({ projectId, limit: fetchLimit });
      const resolved = await Promise.all(next.entries.map(async (e) => [e.href, await deliverableUrl(e.href)] as const));
      if (!alive.current || mine !== seq.current) return;
      setList(next);
      setUrls(Object.fromEntries(resolved));
      setError('');
    } catch (err) {
      if (alive.current && mine === seq.current) setError(errorText(err));
    }
  }, [projectId, fetchLimit]);

  // Another project's list starts over; a wider fetch keeps the rows on screen until it lands.
  useEffect(() => {
    setList(null);
    setExpanded(false);
  }, [projectId]);

  useEffect(() => {
    alive.current = true;
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, REFRESH_MS);
    return () => { alive.current = false; clearInterval(timer); };
  }, [load]);

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setTimeout(() => setCopied((current) => (current === url ? null : current)), 1500);
    } catch {
      setError('Could not copy to the clipboard.');
    }
  };

  const download = async (url: string, path: string) => {
    try {
      await saveFromLink(url, path.split('/').pop() || path);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const manyFolders = (list?.folders.length ?? 0) > 1;
  const whereOf = useCallback((entry: RecentDeliverable) => [
    projectName ? projectName(entry.projectId) : '',
    manyFolders || projectName ? basename(entry.directory) : '',
  ].filter(Boolean).join(' · '), [projectName, manyFolders]);

  const entries = list?.entries;
  const arranged = useMemo(
    () => arrangeDeliverables(entries ?? [], { sort, query, text: (e) => `${e.path} ${whereOf(e)}` }),
    [entries, sort, query, whereOf],
  );
  const visible = expanded ? arranged : arranged.slice(0, limit);
  // What "Show all" would list: every deliverable there is in the default
  // view, otherwise what the wider fetch brought and the filter let through.
  const available = wide ? arranged.length : Math.max(list?.total ?? 0, entries?.length ?? 0);

  return (
    <section className={styles.panel} aria-label={title}>
      <div className={styles.heading}>
        <h3>{title}</h3>
        <ActionButton plain icon={<Refresh fontSize="small" />} label="Refresh" onClick={() => void load()} tip="Look for new deliverables" />
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {!list && !error && <p className={styles.caption}>Loading…</p>}
      {list && list.entries.length === 0 && (
        <p className={styles.empty}>No deliverables yet. When an agent publishes a file for you (a report, a page, a PDF), it is listed here.</p>
      )}
      {list && (Math.max(list.total ?? 0, list.entries.length) > 1 || filtering) && (
        <DeliverableListControls
          sort={sort}
          onSortChange={setSort}
          query={query}
          onQueryChange={setQuery}
          shown={arranged.length}
          total={list.entries.length}
        />
      )}
      {list && list.entries.length > 0 && arranged.length === 0 && <p className={styles.empty}>{noMatchesText(query)}</p>}
      {visible.length > 0 && (
        <ul className={styles.list}>
          {visible.map((entry) => {
            const url = urls[entry.href] ?? entry.url;
            const where = whereOf(entry);
            return (
              <li key={`${entry.sessionId}/${entry.path}`} className={styles.row}>
                <span className={styles.icon} aria-hidden="true">{icon(entry)}</span>
                <div className={styles.main}>
                  <a href={url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick} className={styles.name} title={`Open ${entry.path} in a new tab`}>
                    {entry.isDir ? `${entry.path}/` : entry.path}
                  </a>
                  <span className={styles.meta}>
                    <time dateTime={entry.modified} title={new Date(entry.modified).toLocaleString()}>{relativeTime(entry.modified)}</time>
                    {' · '}{formatBytes(entry.size)}
                    {where && <span title={entry.directory}>{' · '}{where}</span>}
                  </span>
                </div>
                {/* A folder is a page with its assets: the server serves it one file at a time, so there is no single file to save. */}
                {!entry.isDir && (
                  <ActionButton plain icon={<Download fontSize="small" />} label="Download" onClick={() => void download(url, entry.path)} tip={`Download ${entry.path}`} />
                )}
                <ActionButton plain icon={copied === url ? <Check fontSize="small" /> : <Link fontSize="small" />} label={copied === url ? 'Copied' : 'Copy link'} onClick={() => void copy(url)} tip="Copy the link (it opens without signing in)" />
              </li>
            );
          })}
        </ul>
      )}
      {!expanded && available > visible.length && visible.length > 0 && (
        <p className={`${styles.caption} ${styles.more}`}>
          <span>{sort === DEFAULT_DELIVERABLE_SORT ? 'The newest' : 'The first'} {visible.length} of {available}.</span>
          <button type="button" onClick={() => setExpanded(true)}>Show all</button>
        </p>
      )}
      {expanded && arranged.length > limit && (
        <p className={`${styles.caption} ${styles.more}`}>
          <span>{arranged.length} shown.</span>
          <button type="button" onClick={() => setExpanded(false)}>Show fewer</button>
        </p>
      )}
      {wide && list?.truncated && (
        <p className={styles.caption}>Sorted and filtered among the newest {list.entries.length} of {list.total}.</p>
      )}
    </section>
  );
}
