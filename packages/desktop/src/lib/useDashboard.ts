/**
 * The dashboard's data and actions, for the desktop view and the phone alike:
 * the running and paused tasks and the timeline (refreshed every 5 seconds
 * while the page is visible), and Get status / Pause / Resume per task.
 */
import type { DashboardData, TaskStatusReport } from '@syndatis-agent/session-view';
import { useCallback, useEffect, useRef, useState } from 'react';

import { getDashboard, getTaskStatusReport, pauseTask, resumeTask } from './api';

export type TaskAction = 'status' | 'pause' | 'resume';

const HOURS_KEY = 'syndatis.dashboard.hours';
const RANGES = [6, 24, 72, 168];

function readHours(): number {
  try {
    const stored = Number(localStorage.getItem(HOURS_KEY));
    return RANGES.includes(stored) ? stored : 24;
  } catch {
    return 24;
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface DashboardState {
  data?: DashboardData;
  error: string;
  hours: number;
  setHours: (hours: number) => void;
  refresh: () => Promise<void>;
  /** What each task is doing right now (asking for status, pausing, resuming). */
  busy: Record<string, TaskAction>;
  /** The last action's failure, per task. */
  actionError: Record<string, string>;
  /** Status reports asked for in this view, by task (the server's last one is on the task too). */
  reports: Record<string, TaskStatusReport>;
  askStatus: (id: string) => Promise<void>;
  pause: (id: string) => Promise<void>;
  resume: (id: string, note?: string) => Promise<boolean>;
}

export function useDashboard(pollMs = 5000): DashboardState {
  const [data, setData] = useState<DashboardData>();
  const [error, setError] = useState('');
  const [hours, setHoursState] = useState(readHours);
  const [busy, setBusy] = useState<Record<string, TaskAction>>({});
  const [actionError, setActionError] = useState<Record<string, string>>({});
  const [reports, setReports] = useState<Record<string, TaskStatusReport>>({});
  const alive = useRef(true);
  const pending = useRef(false);
  const hoursRef = useRef(hours);
  hoursRef.current = hours;

  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    try {
      const next = await getDashboard(hoursRef.current);
      if (alive.current) { setData(next); setError(''); }
    } catch (err) {
      if (alive.current) setError(message(err));
    } finally {
      pending.current = false;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, pollMs);
    return () => { alive.current = false; clearInterval(timer); };
  }, [refresh, pollMs]);

  const setHours = useCallback((next: number) => {
    setHoursState(next);
    hoursRef.current = next;
    try { localStorage.setItem(HOURS_KEY, String(next)); } catch { /* a convenience only */ }
    void refresh();
  }, [refresh]);

  const act = useCallback(async (id: string, kind: TaskAction, run: () => Promise<void>): Promise<boolean> => {
    setBusy((prev) => ({ ...prev, [id]: kind }));
    setActionError((prev) => { const next = { ...prev }; delete next[id]; return next; });
    try {
      await run();
      return true;
    } catch (err) {
      if (alive.current) setActionError((prev) => ({ ...prev, [id]: message(err) }));
      return false;
    } finally {
      if (alive.current) setBusy((prev) => { const next = { ...prev }; delete next[id]; return next; });
      void refresh();
    }
  }, [refresh]);

  const askStatus = useCallback(async (id: string) => {
    await act(id, 'status', async () => {
      const report = await getTaskStatusReport(id);
      if (alive.current) setReports((prev) => ({ ...prev, [id]: report }));
    });
  }, [act]);
  const pause = useCallback(async (id: string) => { await act(id, 'pause', async () => { await pauseTask(id); }); }, [act]);
  const resume = useCallback((id: string, note?: string) => act(id, 'resume', () => resumeTask(id, note)), [act]);

  return { data, error, hours, setHours, refresh, busy, actionError, reports, askStatus, pause, resume };
}
