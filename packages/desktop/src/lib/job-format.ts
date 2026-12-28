import type { Job } from './api';

export const jobTime = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const every = (minutes: number) => (minutes === 1 ? 'every minute' : minutes % 1440 === 0 ? (minutes === 1440 ? 'every day' : `every ${minutes / 1440} days`)
  : minutes % 60 === 0 ? (minutes === 60 ? 'every hour' : `every ${minutes / 60} hours`) : `every ${minutes} min`);

/** What sets a job off, in words. */
export function triggerText(job: Job): string {
  const { trigger } = job;
  switch (trigger.kind) {
    case 'at': return `Once, ${jobTime(trigger.at)}`;
    case 'every': return `Timer, ${every(trigger.minutes)}`;
    case 'cron': return `Timer, cron ${trigger.schedule}`;
    case 'hook': return `Hook, checked ${every(trigger.minutes)}${job.repeat ? '' : ', fires once'}`;
  }
}

/** Why a job needs a look: it was paused with a reason, or its last run did not fire. */
export function jobTrouble(job: Job): string | undefined {
  if (job.status === 'finished') return undefined;
  const last = job.runs[0];
  return job.statusNote ?? (last?.outcome === 'error' ? last.note ?? 'The last run failed.' : undefined);
}
