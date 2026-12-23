import Check from '@mui/icons-material/Check';
import Delete from '@mui/icons-material/Delete';
import Link from '@mui/icons-material/Link';
import Refresh from '@mui/icons-material/Refresh';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { artifactUrl, deleteArtifact, listArtifacts, type ArtifactList, type ArtifactSummary } from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { errorText } from '../lib/error-text';
import { formatBytes } from '../lib/format';
import { externalLinkClick } from '../lib/open-external';

import ActionButton from './ActionButton';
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

const SCOPE_ICON: Record<ArtifactSummary['scope'], string> = { global: '🌍', project: '🗂️', task: '🧩' };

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
      if (alive.current && mine === seq.current) setError(`Could not load artifacts: ${errorText(err)}`);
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
      setError(errorText(err));
    }
  };

  return (
    <section className={styles.panel} aria-label={title}>
      <div className={styles.heading}>
        <h3>{title}</h3>
        <ActionButton plain icon={<Refresh fontSize="small" />} label="Refresh" onClick={() => void load()} tip="Look for new or updated artifacts" />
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
                    {' · '}{artifact.fileCount} {artifact.fileCount === 1 ? 'file' : 'files'}, {formatBytes(artifact.size)}
                    {' · '}<span title={artifact.path}>{where(artifact, projectName)}</span>
                    {artifact.description && <>{' · '}{artifact.description}</>}
                  </span>
                </div>
                <ActionButton plain icon={copied === url ? <Check fontSize="small" /> : <Link fontSize="small" />} label={copied === url ? 'Copied' : 'Copy link'} onClick={() => void copy(url)} tip="Copy the link (it opens without signing in)" />
                <ActionButton plain icon={<Delete fontSize="small" />} label="Delete" onClick={() => void remove(artifact)} tip={`Delete ${artifact.name}`} aria-label={`Delete ${artifact.name}`} />
              </li>
            );
          })}
        </ul>
      )}
      {list?.truncated && <p className={styles.caption}>The {list.artifacts.length} most recently updated of {list.total}.</p>}
    </section>
  );
}
