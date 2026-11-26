import { isCodingProvider, type ToolCallEntry } from '@syndatis-agent/session-view';
import React from 'react';

import { agentName } from '../lib/agent-labels';
import { isSessionId } from '../lib/session-links';

import { SessionLink } from './Reflection';
import styles from './SessionLaunchNotice.module.css';

/** What a `workspace_launch` started, by the kind it names. */
function executorOf(kind: unknown): string | undefined {
  if (kind === 'chat') return 'Syndatis';
  if (kind === 'workflow') return 'Syndatis workflow';
  return isCodingProvider(kind) ? agentName(kind) : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

export default function SessionLaunchNotice({ call, onOpenSession }: { call: ToolCallEntry; onOpenSession?: (id: string) => void }) {
  if (call.name !== 'workspace_launch' || call.status !== 'done' || call.error != null) return null;
  const result = object(call.result);
  if (!result || result.error || !isSessionId(result.sessionId)) return null;
  const sessionId = result.sessionId;
  const args = object(call.args);
  const title = typeof args?.title === 'string' && args.title.trim() ? args.title
    : typeof args?.prompt === 'string' && args.prompt.trim() ? args.prompt.slice(0, 100) : 'New session';
  const executor = executorOf(args?.kind);
  return <section className={styles.notice} aria-label={`Session started: ${title}`}>
    <div className={styles.details}>
      <span className={styles.label}>Session started{executor ? ` · ${executor}` : ''}</span>
      <strong className={styles.title}>{title}</strong>
      <code className={styles.id}>{sessionId}</code>
    </div>
    <SessionLink className={styles.link} sessionId={sessionId} onOpenSession={onOpenSession} aria-label={`Open session: ${title}`}>
      Open session <span aria-hidden="true">→</span>
    </SessionLink>
  </section>;
}
