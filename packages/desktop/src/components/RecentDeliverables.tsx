import React, { useCallback, useEffect, useRef, useState } from 'react';

import { deliverableUrl, listRecentDeliverables, type RecentDeliverable, type RecentDeliverables as RecentList } from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { externalLinkClick } from '../lib/open-external';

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

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const basename = (dir: string) => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;

/**
 * The files runs published for the user (`deliverable_publish`), newest
 * first, across the deliverables folders of every directory the project's
 * chats ran in. A link opens without signing in.
 */
export default function RecentDeliverables({ projectId, limit = 20, title = 'Deliverables', projectName }: Props) {
  const [list, setList] = useState<RecentList | null>(null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await listRecentDeliverables({ projectId, limit });
      const resolved = await Promise.all(next.entries.map(async (e) => [e.href, await deliverableUrl(e.href)] as const));
      if (!alive.current || mine !== seq.current) return;
      setList(next);
      setUrls(Object.fromEntries(resolved));
      setError('');
    } catch (err) {
      if (alive.current && mine === seq.current) setError(message(err));
    }
  }, [projectId, limit]);

  useEffect(() => {
    alive.current = true;
    setList(null);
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

  const manyFolders = (list?.folders.length ?? 0) > 1;

  return (
    <section className={styles.panel} aria-label={title}>
      <div className={styles.heading}>
        <h3>{title}</h3>
        <button type="button" onClick={() => void load()} title="Look for new deliverables">Refresh</button>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {!list && !error && <p className={styles.caption}>Loading…</p>}
      {list && list.entries.length === 0 && (
        <p className={styles.empty}>No deliverables yet. When an agent publishes a file for you (a report, a page, a PDF), it is listed here.</p>
      )}
      {list && list.entries.length > 0 && (
        <ul className={styles.list}>
          {list.entries.map((entry) => {
            const url = urls[entry.href] ?? entry.url;
            const where = [
              projectName ? projectName(entry.projectId) : '',
              manyFolders || projectName ? basename(entry.directory) : '',
            ].filter(Boolean).join(' · ');
            return (
              <li key={`${entry.sessionId}/${entry.path}`} className={styles.row}>
                <span className={styles.icon} aria-hidden="true">{icon(entry)}</span>
                <div className={styles.main}>
                  <a href={url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick} className={styles.name} title={`Open ${entry.path} in a new tab`}>
                    {entry.isDir ? `${entry.path}/` : entry.path}
                  </a>
                  <span className={styles.meta}>
                    <time dateTime={entry.modified} title={new Date(entry.modified).toLocaleString()}>{relativeTime(entry.modified)}</time>
                    {' · '}{size(entry.size)}
                    {where && <span title={entry.directory}>{' · '}{where}</span>}
                  </span>
                </div>
                <button type="button" onClick={() => void copy(url)} title="Copy the link (it opens without signing in)">
                  {copied === url ? 'Copied' : 'Copy link'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {list?.truncated && <p className={styles.caption}>The newest {list.entries.length} of {list.total}.</p>}
    </section>
  );
}
