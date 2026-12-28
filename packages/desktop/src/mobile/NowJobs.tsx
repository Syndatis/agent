/** Now's scheduled jobs: those in trouble, then the next ones due. Nothing while there are none, or on a server without them. */
import React, { useEffect, useState } from 'react';

import { jobs as jobsApi, type Job } from '../lib/api';
import { jobTime, jobTrouble, triggerText } from '../lib/job-format';

import styles from './now.module.css';

const SHOWN = 3;
const POLL_MS = 60_000;

/** The jobs worth a line, those in trouble first, then by when they are due. */
export function jobsForNow(jobs: Job[]): Job[] {
  return jobs
    .filter((job) => job.status === 'active' || jobTrouble(job))
    .sort((a, b) => Number(!!jobTrouble(b)) - Number(!!jobTrouble(a)) || (a.nextAt ?? '9').localeCompare(b.nextAt ?? '9'));
}

export const NowJobs: React.FC<{ onOpen: () => void; refreshToken?: number }> = ({ onOpen, refreshToken }) => {
  const [jobs, setJobs] = useState<Job[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.hidden) return;
      jobsApi.list().then((list) => { if (alive) setJobs(list.jobs); }).catch(() => {});
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [refreshToken]);

  const listed = jobsForNow(jobs);
  if (listed.length === 0) return null;
  return (
    <section className={styles.section} data-testid="m-jobs">
      <div className={styles.sectionHead}>
        <h2>Scheduled</h2>
        <button type="button" className={styles.linkBtn} onClick={onOpen}>{listed.length > SHOWN ? `All ${listed.length}` : 'Manage'}</button>
      </div>
      <div className={styles.finished}>
        {listed.slice(0, SHOWN).map((job) => {
          const trouble = jobTrouble(job);
          return (
            <div key={job.id} className={styles.finishedRow} data-kind="job" data-error={trouble ? true : undefined}>
              <button type="button" className={styles.finishedMain} onClick={onOpen}>
                <span className={styles.cardTitle}>{job.name}</span>
                <span className={styles.finishedMeta}>
                  {trouble ? <strong>{job.status === 'paused' ? 'Paused: ' : ''}{trouble}</strong>
                    : <>{triggerText(job)}{job.nextAt && ` · ${job.trigger.kind === 'hook' ? 'next check' : 'next'} ${jobTime(job.nextAt)}`}</>}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
};
