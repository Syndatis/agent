import React, { useCallback, useEffect, useRef, useState } from 'react';

import { artifactUrl, deleteArtifact, listArtifacts, type ArtifactList, type ArtifactSummary } from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { externalLinkClick } from '../lib/open-external';

import styles from './RecentDeliverables.module.css';

interface Props {
  /** One project's artifacts (its own and its tasks'); without it, every one. */
  projectId?: string;
  taskId?: string;
  limit?: number;
  title?: string;
  onCountChange?: (count: number) => void;
  /** Names a row's project (the dashboard lists all of them). */
  projectName?: (id: string) => string;
}

const REFRESH_MS = 30_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const SCOPE_ICON: Record<ArtifactSummary['scope'], string> = { global: '🌍', project: '🗂️', task: '🧩' };

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function where(artifact: ArtifactSummary, projectName?: (id: string) => string): string {
  if (artifact.scope === 'global') return 'global';
  const project = artifact.projectId ? (projectName ? projectName(artifact.projectId) : '') : '';
  const task = artifact.scope === 'task' && artifact.taskId ? artifact.taskId.slice(artifact.taskId.indexOf(':') + 1) : '';
  return [project, artifact.scope === 'task' ? `task ${task}` : 'project'].filter(Boolean).join(' · ');
}

/**
 * The artifacts runs keep up to date for the user (`artifact_create`), most
 * recently updated first. A link shows the artifact as it is now and opens
 * without signing in.
 */
export default function RecentArtifacts({ projectId, taskId, limit = 20, title = 'Artifacts', projectName, onCountChange }: Props) {
  const [list, setList] = useState<ArtifactList | null>(null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await listArtifacts({ projectId, taskId, limit });
      const resolved = await Promise.all(next.artifacts.map(async (a) => [a.href, await artifactUrl(a.href)] as const));
      if (!alive.current || mine !== seq.current) return;
      setList(next);
      setUrls(Object.fromEntries(resolved));
      setError('');
      onCountChange?.(next.total ?? next.artifacts.length);
    } catch (err) {
      if (alive.current && mine === seq.current) setError(`Could not load artifacts: ${message(err)}`);
    }
  }, [projectId, taskId, limit, onCountChange]);

  useEffect(() => {
    alive.current = true;
    setList(null);
    setError('');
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

  const remove = async (artifact: ArtifactSummary) => {
    if (!window.confirm(`Delete the artifact "${artifact.name}" and all ${artifact.fileCount} of its files?`)) return;
    try {
      await deleteArtifact(artifact.id);
      await load();
    } catch (err) {
      setError(message(err));
    }
  };

  return (
    <section className={styles.panel} aria-label={title}>
      <div className={styles.heading}>
        <h3>{title}</h3>
        <button type="button" onClick={() => void load()} title="Look for new or updated artifacts">Refresh</button>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {!list && !error && <p className={styles.caption}>Loading…</p>}
      {list && !error && list.artifacts.length === 0 && (
        <p className={styles.empty}>No artifacts yet. When an agent keeps something up to date for you (a dashboard, a status page), it is listed here.</p>
      )}
      {list && list.artifacts.length > 0 && (
        <ul className={styles.list}>
          {list.artifacts.map((artifact) => {
            const url = urls[artifact.href] ?? artifact.url;
            return (
              <li key={artifact.id} className={styles.row}>
                <span className={styles.icon} aria-hidden="true">{SCOPE_ICON[artifact.scope]}</span>
                <div className={styles.main}>
                  <a href={url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick} className={styles.name} title={artifact.description || `Open ${artifact.name} in a new tab`}>
                    {artifact.name}
                  </a>
                  <span className={styles.meta}>
                    <time dateTime={artifact.modified} title={new Date(artifact.modified).toLocaleString()}>{relativeTime(artifact.modified)}</time>
                    {' · '}{artifact.fileCount} {artifact.fileCount === 1 ? 'file' : 'files'}, {size(artifact.size)}
                    {' · '}<span title={artifact.path}>{where(artifact, projectName)}</span>
                    {artifact.description && <>{' · '}{artifact.description}</>}
                  </span>
                </div>
                <button type="button" onClick={() => void copy(url)} title="Copy the link (it opens without signing in)">
                  {copied === url ? 'Copied' : 'Copy link'}
                </button>
                <button type="button" onClick={() => void remove(artifact)} title={`Delete ${artifact.name}`} aria-label={`Delete ${artifact.name}`}>
                  Delete
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {list?.truncated && <p className={styles.caption}>The {list.artifacts.length} most recently updated of {list.total}.</p>}
    </section>
  );
}
