/**
 * The sessions list: recent chats and workflow runs, grouped by the project
 * and task they are filed under, newest first inside each group.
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

import styles from './mobile.module.css';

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
  onSettings: () => void;
  refreshToken?: number;
}> = ({ onOpen, onNew, onSettings, refreshToken }) => {
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setError(null);
    Promise.all([
      getRecentChats(50),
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

  const groups = useMemo(() => (rows ? groupRows(rows) : []), [rows]);

  return (
    <div className={`${styles.screen} ${styles.relative}`} data-testid="mobile-sessions">
      <header className={styles.topBar}>
        <div className={styles.topTitle}>Sessions</div>
        <button type="button" className={styles.iconButton} onClick={() => setTick((t) => t + 1)} aria-label="Refresh">
          ⟳
        </button>
        <button type="button" className={styles.iconButton} onClick={onSettings} aria-label="Settings">
          ⚙
        </button>
      </header>
      {error && (
        <div className={styles.banner} role="alert">
          {error}
        </div>
      )}
      <div className={styles.scroll}>
        {rows === null ? (
          <div className={styles.empty}>Loading…</div>
        ) : rows.length === 0 ? (
          <div className={styles.empty}>No sessions yet. Tap + to start one.</div>
        ) : (
          groups.map((g) => (
            <div key={`${g.projectId}/${g.taskId}`} className={styles.list}>
              <div className={styles.groupTitle}>{scopeLabel(projects, g)}</div>
              {g.rows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className={styles.row}
                  onClick={() => onOpen(row.id)}
                  data-testid="mobile-session-row"
                >
                  <span className={styles.cardIcon}>{row.kind === 'chat' ? '💬' : '⚙'}</span>
                  <span className={styles.rowBody}>
                    <span className={styles.rowTitle}>{row.title}</span>
                    <span className={styles.rowMeta}>
                      {when(row.updatedAt)}
                      {row.directory ? ` · ${row.directory.split('/').filter(Boolean).pop() ?? row.directory}` : ''}
                    </span>
                  </span>
                  {row.status && (
                    <span className={styles.status} data-status={row.status}>
                      {row.status}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ))
        )}
      </div>
      <button type="button" className={styles.fab} onClick={onNew} aria-label="New session">
        +
      </button>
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
