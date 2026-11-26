/** The next fire time of the wakeups Claude Code schedules (local time). */
import { nextCronFire } from '../../../../src/services/coding/cron.js';

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 0, 0);

test('a one-shot wakeup fires at its minute, once; a passed one is not re-armed within the horizon', () => {
  expect(nextCronFire('14 23 5 10 *', at(2026, 10, 5, 23, 9))).toEqual(at(2026, 10, 5, 23, 14));
  expect(nextCronFire('14 23 5 10 *', at(2026, 10, 5, 23, 20))).toBeUndefined();
});

test('steps, ranges and lists', () => {
  expect(nextCronFire('*/5 * * * *', at(2026, 10, 5, 23, 11))).toEqual(at(2026, 10, 5, 23, 15));
  expect(nextCronFire('0 9-17/4 * * *', at(2026, 10, 5, 10, 0))).toEqual(at(2026, 10, 5, 13, 0));
  expect(nextCronFire('30 8,20 * * *', at(2026, 10, 5, 9, 0))).toEqual(at(2026, 10, 5, 20, 30));
});

test('day-of-week, with 7 as Sunday, and the either-day rule when both are restricted', () => {
  // 2026-10-05 is a Monday.
  expect(nextCronFire('0 9 * * 0', at(2026, 10, 5, 12, 0))).toEqual(at(2026, 10, 11, 9, 0));
  expect(nextCronFire('0 9 * * 7', at(2026, 10, 5, 12, 0))).toEqual(at(2026, 10, 11, 9, 0));
  expect(nextCronFire('0 9 20 * 3', at(2026, 10, 5, 12, 0))).toEqual(at(2026, 10, 7, 9, 0));
});

test('an unreadable expression has no next time', () => {
  for (const bad of ['', '* * * *', '61 * * * *', 'every 5 minutes', '1-0 * * * *']) {
    expect(nextCronFire(bad, at(2026, 10, 5, 12, 0))).toBeUndefined();
  }
});

test('a recurring schedule searched from a minute back matches the slot that just fired; from that slot, the next one', () => {
  // A */5 wakeup fired at 12:00 and its turn ended at 12:00:40: a minute back is 11:59:40.
  const ended = new Date(at(2026, 10, 5, 12, 0).getTime() + 40_000);
  expect(nextCronFire('*/5 * * * *', new Date(ended.getTime() - 60_000))).toEqual(at(2026, 10, 5, 12, 0));
  expect(nextCronFire('*/5 * * * *', at(2026, 10, 5, 12, 0))).toEqual(at(2026, 10, 5, 12, 5));
});
