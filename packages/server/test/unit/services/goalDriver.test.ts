/**
 * A goal whose task is paused on the dashboard is not reminded, and its
 * session is not loaded back into memory just to find that out.
 */
import type { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { GoalDriver, type GoalSessions } from '../../../src/services/goal-driver.js';

function sessions(paused: string[]) {
  return {
    getSession: vi.fn(() => null),
    getOrResumeSession: vi.fn(async () => null),
    listSessions: () => [],
    isTaskPaused: vi.fn(async (id: string) => paused.includes(id)),
  } satisfies GoalSessions;
}

test('a paused task is not loaded to be reminded', async () => {
  const port = sessions(['sess_paused']);
  const driver = new GoalDriver(port);
  expect(await driver.fire('sess_paused')).toBe(false);
  expect(port.getOrResumeSession).not.toHaveBeenCalled();
  driver.stop();
});

test('the sweep schedules no reminder for a paused task', async () => {
  const port = sessions(['sess_paused']);
  const goal = { text: 'Ship it', state: 'on' as const };
  const store = { listGoalSessions: async () => [{ sessionId: 'sess_paused', goal }, { sessionId: 'sess_free', goal }] } as unknown as ChatHistoryStore;
  const driver = new GoalDriver(port, store, 60_000);
  const schedule = vi.spyOn(driver, 'schedule');
  await driver.sweepOnce();
  expect(schedule.mock.calls.map(([id]) => id)).toEqual(['sess_free']);
  driver.stop();
});
