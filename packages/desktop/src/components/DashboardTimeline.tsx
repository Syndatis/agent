import type { DashboardTimeline as Timeline, TimelinePush, TimelineRow } from '@syndatis-agent/session-view';
import React, { useRef, useState } from 'react';

import styles from './DashboardTimeline.module.css';
import { ReflectIcon, SessionLink } from './Reflection';

/** The ranges the timeline offers, in hours. */
export const TIMELINE_RANGES: Array<{ hours: number; label: string }> = [
  { hours: 6, label: '6h' },
  { hours: 24, label: '24h' },
  { hours: 72, label: '3d' },
  { hours: 168, label: '7d' },
];

/** Rows a project shows before "more". */
const ROWS_SHOWN = 5;
const HOUR = 3_600_000;
const MAINTENANCE_KEY = 'syndatis.timeline.showMaintenance';

function readShowMaintenance(): boolean {
  try {
    return localStorage.getItem(MAINTENANCE_KEY) === '1';
  } catch {
    return false;
  }
}

interface Props {
  timeline: Timeline;
  hours: number;
  onHoursChange: (hours: number) => void;
  onOpenSession: (id: string) => void;
  /**
   * `stacked` (phones): each task's name above its bar, and a tap on a bar or
   * a push shows what it is rather than opening the session (there is no
   * hover to show it); the name opens it.
   */
  variant?: 'columns' | 'stacked';
}

interface Tip {
  left: number;
  top: number;
  /** Which way it extends from its mark, so it stays inside the chart. */
  align: 'start' | 'center' | 'end';
  title: string;
  lines: string[];
}

const STATE_LABELS: Record<string, string> = {
  running: 'running', 'needs-input': 'needs input', paused: 'paused', completed: 'finished', idle: 'idle',
  interrupted: 'interrupted', error: 'failed',
};

const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const dateTime = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** Axis ticks on local-time boundaries: hours for a short range, days for a long one. */
export function timelineTicks(
  from: number,
  to: number,
  /** A narrow chart: at most this many ticks, labelled by the hour alone. */
  compact?: { maxTicks: number },
): Array<{ at: number; label: string; day: boolean }> {
  const span = to - from;
  let stepHours = span <= 8 * HOUR ? 1 : span <= 26 * HOUR ? 3 : span <= 4 * 24 * HOUR ? 12 : 24;
  if (compact) {
    for (const step of [1, 2, 3, 6, 12, 24, 48]) {
      if (step >= stepHours && span / (step * HOUR) <= compact.maxTicks) { stepHours = step; break; }
    }
  }
  const start = new Date(from);
  start.setMinutes(0, 0, 0);
  if (stepHours >= 24) start.setHours(0);
  else start.setHours(Math.ceil(start.getHours() / stepHours) * stepHours);
  const out: Array<{ at: number; label: string; day: boolean }> = [];
  for (const cursor = start; cursor.getTime() <= to; cursor.setHours(cursor.getHours() + stepHours)) {
    const at = cursor.getTime();
    if (at < from) continue;
    const day = cursor.getHours() === 0;
    out.push({
      at,
      day,
      label: day
        ? cursor.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })
        : compact
          ? cursor.toLocaleTimeString(undefined, { hour: 'numeric' })
          : cursor.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
    });
  }
  return out;
}

export default function DashboardTimeline({ timeline, hours, onHoursChange, onOpenSession, variant = 'columns' }: Props) {
  const stacked = variant === 'stacked';
  const { from, to } = timeline;
  const root = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Upkeep runs (knowledge consolidation: one per project and task, weekly) are
  // left out unless asked for; a lane left with nothing to show goes too.
  const [showMaintenance, setShowMaintenance] = useState(readShowMaintenance);
  const maintenance = timeline.lanes.reduce((n, lane) => n + lane.rows.filter((r) => r.maintenance).length, 0);
  const lanes = showMaintenance
    ? timeline.lanes
    : timeline.lanes
      .map((lane) => ({ ...lane, rows: lane.rows.filter((r) => !r.maintenance) }))
      .filter((lane) => lane.rows.length > 0 || lane.pushes.length > 0);
  const toggleMaintenance = () => {
    setShowMaintenance((on) => {
      try {
        localStorage.setItem(MAINTENANCE_KEY, on ? '0' : '1');
      } catch {
        // remembered only when storage allows
      }
      return !on;
    });
  };
  const pct = (at: number) => `${(Math.min(Math.max(at, from), to) - from) / (to - from) * 100}%`;
  // None so close to the right edge that its label runs into "now".
  const ticks = timelineTicks(from, to, stacked ? { maxTicks: 5 } : undefined).filter((tick) => (tick.at - from) / (to - from) < 0.9);

  const show = (target: HTMLElement, title: string, lines: string[]) => {
    const box = root.current?.getBoundingClientRect();
    const mark = target.getBoundingClientRect();
    if (!box) return;
    const left = mark.left - box.left + mark.width / 2;
    const align = left < 170 ? 'start' : left > box.width - 170 ? 'end' : 'center';
    setTip({ left, top: mark.top - box.top, align, title, lines });
  };
  const hide = () => setTip(null);
  const hover = (title: string, lines: string[]) => ({
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => show(e.currentTarget, title, lines),
    onFocus: (e: React.FocusEvent<HTMLElement>) => show(e.currentTarget, title, lines),
    onMouseLeave: hide,
    onBlur: hide,
  });

  const grid = ticks.map((tick) => (
    <span key={tick.at} className={tick.day ? styles.gridDay : styles.grid} style={{ left: pct(tick.at) }} aria-hidden="true" />
  ));

  const pushMark = (push: TimelinePush) => {
    const what = push.deleted ? `Deleted ${push.remote}/${push.branch}` : `Pushed ${push.branch} to ${push.remote}`;
    const lines = [
      `${push.repo} · ${dateTime(push.at)}`,
      ...(push.subject ? [`${push.sha.slice(0, 9)} ${push.subject}`] : push.sha ? [push.sha.slice(0, 9)] : []),
      ...(push.taskTitle ? [`While "${push.taskTitle}" was working there`] : []),
    ];
    return (
      <button
        key={`${push.repo}:${push.branch}:${push.at}`}
        type="button"
        className={`${styles.push} ${push.deleted ? styles.pushDeleted : ''}`}
        style={{ left: pct(push.at) }}
        aria-label={`${what}, ${dateTime(push.at)}`}
        onClick={(e) => (stacked ? show(e.currentTarget, what, lines) : push.taskId && onOpenSession(push.taskId))}
        {...hover(what, lines)}
      />
    );
  };

  const spanMarks = (row: TimelineRow) => row.spans.map(([start, end]) => {
    const live = end >= to - 60_000 && (row.state === 'running' || row.state === 'needs-input');
    const lines = [`${time(start)} – ${live ? 'now' : time(end)} · ${duration(end - start)}`, `Now ${STATE_LABELS[row.state] ?? row.state}`];
    return (
      <button
        key={start}
        type="button"
        className={`${styles.span} ${live ? styles.spanLive : ''}`}
        style={{ left: pct(start), width: `calc(${pct(end)} - ${pct(start)})` }}
        aria-label={`${row.title}: active ${lines[0]}`}
        onClick={(e) => (stacked ? show(e.currentTarget, row.title, lines) : onOpenSession(row.id))}
        {...hover(row.title, lines)}
      />
    );
  });

  return (
    <section className={`${styles.timeline} ${stacked ? styles.stacked : ''}`} ref={root} aria-label="Timeline">
      <div className={styles.controls}>
        <h3>Timeline</h3>
        <div className={styles.legend} aria-label="Legend">
          <span><i className={styles.legendSpan} aria-hidden="true" />active</span>
          <span><i className={styles.legendLive} aria-hidden="true" />running now</span>
          <span><i className={styles.legendPush} aria-hidden="true" />git push</span>
        </div>
        {maintenance > 0 && (
          <button
            type="button"
            className={styles.maintenance}
            aria-pressed={showMaintenance}
            title="Upkeep the server runs on its own, such as knowledge consolidation"
            onClick={toggleMaintenance}
          >
            Maintenance ({maintenance})
          </button>
        )}
        <div className={styles.ranges} role="group" aria-label="Time range">
          {TIMELINE_RANGES.map((range) => (
            <button key={range.hours} type="button" aria-pressed={hours === range.hours} onClick={() => onHoursChange(range.hours)}>
              {range.label}
            </button>
          ))}
        </div>
      </div>

      {lanes.length === 0 ? (
        <p className={styles.empty}>Nothing was active or pushed in this range.</p>
      ) : (
        <div className={styles.chart}>
          <div className={styles.row}>
            <div className={styles.label} />
            <div className={`${styles.track} ${styles.axis}`}>
              {ticks.map((tick) => (
                <span key={tick.at} className={tick.day ? styles.tickDay : styles.tick} style={{ left: pct(tick.at) }}>{tick.label}</span>
              ))}
              <span className={styles.now} style={{ left: '100%' }}>now</span>
            </div>
          </div>
          {lanes.map((lane) => {
            const open = expanded.has(lane.projectId);
            const reflections = lane.rows.filter((r) => r.reflectionOf).length;
            const tasks = lane.rows.length - reflections;
            const rows = open ? lane.rows : lane.rows.slice(0, ROWS_SHOWN);
            const shown = new Set(rows.map((r) => r.id));
            const pushesOf = (id: string) => lane.pushes.filter((p) => p.taskId === id);
            const loose = lane.pushes.filter((p) => !p.taskId || !shown.has(p.taskId));
            return (
              <div key={lane.projectId} className={styles.lane}>
                <div className={`${styles.row} ${styles.laneHead}`}>
                  <div className={styles.label}>
                    <strong title={lane.name}>{lane.name}</strong>
                    <small>
                      {tasks} task{tasks === 1 ? '' : 's'}
                      {reflections > 0 && ` · ${reflections} reflection${reflections === 1 ? '' : 's'}`}
                      {lane.pushes.length > 0 && ` · ${lane.pushes.length} push${lane.pushes.length === 1 ? '' : 'es'}`}
                    </small>
                  </div>
                  <div className={styles.track}>{grid}{loose.map(pushMark)}</div>
                </div>
                {rows.map((row) => (
                  <div key={row.id} className={styles.row}>
                    <div className={styles.rowLabel}>
                      <button type="button" className={styles.label} onClick={() => onOpenSession(row.id)} title={`${row.title} — ${STATE_LABELS[row.state] ?? row.state}`}>
                        <i className={styles.state} data-state={row.state} aria-hidden="true" />
                        {row.reflectionOf && <ReflectIcon size={12} />}
                        <span>{row.title}</span>
                      </button>
                      {row.reflectionOf && (
                        <div className={styles.reflectionTarget}>
                          <span>Reflection on</span>
                          <SessionLink
                            sessionId={row.reflectionOf.id}
                            onOpenSession={onOpenSession}
                            className={styles.reflectionLink}
                            title={`Open ${row.reflectionOf.title || row.reflectionOf.id}`}
                          >
                            {row.reflectionOf.title || row.reflectionOf.id}
                          </SessionLink>
                        </div>
                      )}
                    </div>
                    <div className={styles.track}>{grid}{spanMarks(row)}{pushesOf(row.id).map(pushMark)}</div>
                  </div>
                ))}
                {lane.rows.length > ROWS_SHOWN && (
                  <button
                    type="button"
                    className={styles.more}
                    onClick={() => setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(lane.projectId)) next.delete(lane.projectId);
                      else next.add(lane.projectId);
                      return next;
                    })}
                  >
                    {open ? 'Show fewer' : `${lane.rows.length - ROWS_SHOWN} more`}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {tip && (
        <div className={styles.tip} data-align={tip.align} style={{ left: tip.left, top: tip.top }} role="tooltip">
          <strong>{tip.title}</strong>
          {tip.lines.map((line) => <span key={line}>{line}</span>)}
        </div>
      )}
    </section>
  );
}
