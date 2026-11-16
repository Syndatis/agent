/**
 * The sessions list: recent chats and workflow runs, grouped by the project
 * and task they are filed under, newest first inside each group. A group's
 * heading opens its project's overview; the folder button opens every
 * project's, where projects and tasks are created.
 */
import React, { useEffect, useMemo, useState } from 'react';

import {
  getRecentChats,
  getRecentWorkflows,
  listProjects,
  type ProjectWithTasks,
  type RecentChatSummary,
  type RecentWorkflowSummary,
} from '../lib/api';
import { GENERAL_PROJECT_ID, defaultTaskId, scopeLabel } from '../lib/workspace-scope';

import { FolderIcon, PlusIcon, RefreshIcon } from './icons';
import styles from './mobile.module.css';
import now from './now.module.css';

export interface SessionRow {
  id: string;
  kind: 'chat' | 'workflow';
  title: string;
  projectId: string;
  taskId: string;
  directory?: string;
  status?: string;
  updatedAt: string;
}

export function toRows(chats: RecentChatSummary[], workflows: RecentWorkflowSummary[]): SessionRow[] {
  const rows: SessionRow[] = [
    ...chats.map((c) => ({
      id: c.sessionId,
      kind: 'chat' as const,
      title: c.title?.trim() || 'Chat',
      projectId: c.projectId ?? GENERAL_PROJECT_ID,
      taskId: c.taskId ?? defaultTaskId(c.projectId ?? GENERAL_PROJECT_ID),
      directory: c.projectDirectory,
      updatedAt: c.updatedAt ?? c.createdAt,
    })),
    ...workflows.map((w) => ({
      id: w.executionId,
      kind: 'workflow' as const,
      title: w.title?.trim() || w.workflowPath.split('/').pop()?.replace(/\.json$/, '') || 'Workflow',
      projectId: GENERAL_PROJECT_ID,
      taskId: defaultTaskId(GENERAL_PROJECT_ID),
      status: w.status,
      updatedAt: w.updatedAt ?? w.startTime,
    })),
  ];
  return rows.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export interface SessionGroup {
  projectId: string;
  taskId: string;
  rows: SessionRow[];
}

/** Rows grouped by scope, groups ordered by their newest session. */
export function groupRows(rows: SessionRow[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const row of rows) {
    const key = `${row.projectId}|${row.taskId}`;
    let g = groups.get(key);
    if (!g) {
      g = { projectId: row.projectId, taskId: row.taskId, rows: [] };
      groups.set(key, g);
    }
    g.rows.push(row);
  }
  return [...groups.values()];
}

export const MobileSessions: React.FC<{
  onOpen: (id: string) => void;
  onNew: () => void;
  refreshToken?: number;
  /** Open a project's overview, or every project's with ''. */
  onOpenProject?: (projectId: string) => void;
}> = ({ onOpen, onNew, refreshToken, onOpenProject }) => {
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState('');

  useEffect(() => {
    let alive = true;
    setError(null);
    Promise.all([
      getRecentChats(80),
      getRecentWorkflows(30).catch(() => [] as RecentWorkflowSummary[]),
      listProjects().catch(() => [] as ProjectWithTasks[]),
    ])
      .then(([chats, workflows, projs]) => {
        if (!alive) return;
        setRows(toRows(chats, workflows));
        setProjects(projs);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not load sessions');
      });
    return () => {
      alive = false;
    };
  }, [tick, refreshToken]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (rows ?? []).filter((r) => !q || `${r.title} ${r.directory ?? ''}`.toLowerCase().includes(q));
  }, [rows, query]);
  const groups = useMemo(() => groupRows(shown), [shown]);

  return (
    <div className={now.app} data-testid="mobile-sessions">
      <header className={now.bar}>
        <h1>Sessions</h1>
        {onOpenProject && (
          <button type="button" className={now.barButton} onClick={() => onOpenProject('')} aria-label="Projects" data-testid="m-projects"><FolderIcon /></button>
        )}
        <button type="button" className={now.barButton} onClick={() => setTick((t) => t + 1)} aria-label="Refresh"><RefreshIcon /></button>
        <button type="button" className={now.barButton} onClick={onNew} aria-label="New session"><PlusIcon /></button>
      </header>
      <div className={now.body}>
        <input
          className={styles.search}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search sessions"
          aria-label="Search sessions"
        />
        {error && <div className={now.alert} role="alert">{error}</div>}
        {rows === null ? (
          <div className={now.thinking}><span className={now.spin} />Loading…</div>
        ) : shown.length === 0 ? (
          <div className={now.empty}>{rows.length === 0 ? 'No sessions yet. Tap + to start one.' : 'Nothing matches.'}</div>
        ) : (
          groups.map((g) => (
            <section key={`${g.projectId}/${g.taskId}`} className={now.section}>
              <div className={now.sectionHead}>
                {onOpenProject ? (
                  <h2>
                    <button type="button" className={now.linkBtn} onClick={() => onOpenProject(g.projectId)} title="Open the project's overview">
                      {scopeLabel(projects, g)}
                    </button>
                  </h2>
                ) : (
                  <h2>{scopeLabel(projects, g)}</h2>
                )}
                <span>{g.rows.length}</span>
              </div>
              <div className={styles.cardList}>
                {g.rows.map((row) => (
                  <button key={row.id} type="button" className={styles.row} onClick={() => onOpen(row.id)} data-testid="mobile-session-row">
                    <span className={styles.rowIcon} data-kind={row.kind} aria-hidden="true">{row.kind === 'chat' ? '💬' : '⚙'}</span>
                    <span className={styles.rowBody}>
                      <span className={styles.rowTitle}>{row.title}</span>
                      <span className={styles.rowMeta}>
                        {when(row.updatedAt)}
                        {row.directory ? ` · ${row.directory.split('/').filter(Boolean).pop() ?? row.directory}` : ''}
                      </span>
                    </span>
                    {row.status && <span className={styles.status} data-status={row.status}>{row.status}</span>}
                  </button>
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
};

/** "5 min ago", "3 h ago", a date past a week. */
export function when(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const m = Math.round((now - t) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d ago`;
  return new Date(t).toLocaleDateString();
}

export default MobileSessions;
