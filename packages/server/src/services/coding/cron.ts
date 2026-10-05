/**
 * The next time a 5-field cron expression (`minute hour day-of-month month
 * day-of-week`, local time) matches — enough to fire the wakeups Claude Code
 * schedules (`ScheduleWakeup`, `CronCreate`), which it reports to the Stop
 * hook but does not fire itself when the Agent SDK drives it.
 *
 * Fields take `*`, numbers, lists (`1,15`), ranges (`1-5`) and steps (`*\/5`,
 * `10-30/5`). As in cron, when both day fields are restricted a day matches
 * if EITHER does. Day-of-week 0 and 7 are Sunday.
 */

const RANGES: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** The values one field allows, or undefined when it cannot be read. */
function field(spec: string, [lo, hi]: [number, number]): Set<number> | undefined {
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return undefined;
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === '*' ? lo : Number(m[2]);
    const to = m[1] === '*' ? hi : m[3] ? Number(m[3]) : m[4] ? hi : from;
    if (step < 1 || from < lo || to > hi || from > to) return undefined;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

/**
 * The first matching minute strictly after `after`, searched up to
 * `horizonDays` ahead; undefined for an unreadable expression or none in
 * range. A one-shot wakeup whose time has passed matches again only a year
 * on, so the horizon also keeps a stale one from being re-armed.
 */
export function nextCronFire(schedule: string, after: Date, horizonDays = 31): Date | undefined {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const sets = parts.map((p, i) => field(p, RANGES[i]));
  if (sets.some((s) => !s)) return undefined;
  const [minutes, hours, days, months, weekdays] = sets as Array<Set<number>>;
  if (weekdays.has(7)) weekdays.add(0);
  const domRestricted = parts[2] !== '*';
  const dowRestricted = parts[4] !== '*';
  const t = new Date(after.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  const end = after.getTime() + horizonDays * 86_400_000;
  while (t.getTime() <= end) {
    if (!months.has(t.getMonth() + 1)) {
      t.setMonth(t.getMonth() + 1, 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    const dom = days.has(t.getDate());
    const dow = weekdays.has(t.getDay());
    const dayOk = domRestricted && dowRestricted ? dom || dow : domRestricted ? dom : dowRestricted ? dow : true;
    if (!dayOk) {
      t.setDate(t.getDate() + 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (minutes.has(t.getMinutes())) return t;
    t.setMinutes(t.getMinutes() + 1);
  }
  return undefined;
}
