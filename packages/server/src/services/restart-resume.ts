import type { TaskPauseRecord } from '@syndatis-agent/session-view';

import type { ChatHistoryStore } from './ChatHistoryStore.js';

export const RESTART_STATE_KEY = 'server.restart';
export interface RestartBatch {
  bootId: string;
  pausedAt: string;
  ids: string[];
}

/**
 * The tasks a shutdown recorded: every restart pause carrying the batch's
 * `pausedAt`, which recordRestart stores before any pause. Its `ids` are
 * written last, so a shutdown cut short leaves them empty while the pauses
 * it saved are there (2026-11-05: one task saved, none resumed).
 */
export function qualifyingRestartPauses(
  batch: RestartBatch | null,
  records: Array<{ sessionId: string; record: TaskPauseRecord }>,
  now = Date.now(),
  maxAgeMs = 600_000,
): string[] {
  if (!batch || typeof batch.pausedAt !== 'string') return [];
  const age = now - Date.parse(batch.pausedAt);
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return [];
  return records.filter(({ record }) =>
    record.reason === 'restart' && record.pausedAt === batch.pausedAt,
  ).map(({ sessionId }) => sessionId);
}

export async function resumeAfterRestart(
  store: ChatHistoryStore,
  resume: (id: string) => Promise<unknown>,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const raw = await store.takeState(RESTART_STATE_KEY);
  if (!raw || env.SYNDATIS_AUTO_RESUME === '0') return;
  let batch: RestartBatch;
  try { batch = JSON.parse(raw) as RestartBatch; }
  catch { console.warn('[restart] ignoring invalid shutdown batch'); return; }
  const number = (value: string | undefined, fallback: number) => value && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
  const ids = qualifyingRestartPauses(batch, await store.listPauses<TaskPauseRecord>(), Date.now(),
    number(env.SYNDATIS_AUTO_RESUME_MAX_AGE_MS, 600_000));
  console.log('[restart] boot sweep: ' + ids.length + ' task(s) from shutdown ' + batch?.bootId);
  for (let i = 0; i < ids.length; i++) {
    if (i > 0) {
      const { setTimeout } = await import('node:timers/promises');
      await setTimeout(number(env.SYNDATIS_AUTO_RESUME_STAGGER_MS, 3000), undefined, { signal }).catch(() => {});
    }
    if (signal.aborted) return;
    if (!qualifyingRestartPauses(batch, await store.listPauses<TaskPauseRecord>(), Date.now(), Infinity).includes(ids[i])) continue;
    try { await resume(ids[i]); }
    catch (err) { console.warn('[restart] skipped ' + ids[i] + ':', err); }
  }
}
