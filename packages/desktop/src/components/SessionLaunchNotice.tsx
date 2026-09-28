import type { ToolCallEntry } from '@syndatis-agent/session-view';
import React from 'react';

import { isSessionId, sessionHref } from '../lib/session-links';

import styles from './SessionLaunchNotice.module.css';

const executors: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', chat: 'Syndatis', workflow: 'Syndatis workflow' };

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
  const executor = typeof args?.kind === 'string' ? executors[args.kind] : undefined;
  return <section className={styles.notice} aria-label={`Session started: ${title}`}>
    <div className={styles.details}>
      <span className={styles.label}>Session started{executor ? ` · ${executor}` : ''}</span>
      <strong className={styles.title}>{title}</strong>
      <code className={styles.id}>{sessionId}</code>
    </div>
    <a className={styles.link} href={sessionHref(sessionId)} aria-label={`Open session: ${title}`} onClick={(event) => {
      if (!onOpenSession || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onOpenSession(sessionId);
    }}>Open session <span aria-hidden="true">→</span></a>
  </section>;
}
