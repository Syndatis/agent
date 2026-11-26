import React, { useEffect, useState } from 'react';

import { getWorkflowProjectId, type SessionSnapshot } from '../lib/api';
import { isPlainClick, projectHref } from '../lib/session-links';
import { GENERAL_PROJECT_ID } from '../lib/workspace-scope';

import styles from './ProjectDashboardLink.module.css';

export default function ProjectDashboardLink({ session, onOpenProject }: {
  session: SessionSnapshot;
  onOpenProject?: (projectId: string) => void;
}) {
  const knownProject = typeof session.metadata?.projectId === 'string' ? session.metadata.projectId
    : session.type === 'chat' ? GENERAL_PROJECT_ID : undefined;
  const executionId = session.metadata?.executionId;
  const [resolved, setResolved] = useState<{ sessionId: string; projectId: string }>();
  useEffect(() => {
    if (knownProject) return;
    let alive = true;
    void getWorkflowProjectId(typeof executionId === 'string' ? executionId : session.id).then((projectId) => {
      if (alive) setResolved({ sessionId: session.id, projectId });
    }).catch(() => {});
    return () => { alive = false; };
  }, [knownProject, session.id, executionId]);
  const projectId = knownProject || (resolved?.sessionId === session.id ? resolved.projectId : undefined);
  if (!projectId) return null;
  return <a className={styles.link} href={projectHref(projectId)} title={`Open the dashboard for project ${projectId}`} onClick={(event) => {
    if (!onOpenProject || !isPlainClick(event)) return;
    event.preventDefault();
    onOpenProject(projectId);
  }}><span aria-hidden="true">←</span> Project dashboard</a>;
}
