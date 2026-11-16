/**
 * The small pure pieces of the parity commands: artifact rows, the CLI
 * sign-in summary, telling a new server boot apart, and a persisted workflow
 * run shown as a session.
 */
import type { AgentStatusReport } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { describeAgentStatus } from '../../src/commands/agent-login';
import { artifactItems, relativeTime } from '../../src/commands/artifacts';
import { isNewBoot } from '../../src/commands/server-restart';
import { fromWorkflowHistory } from '../../src/views/sessions-tree';

describe('artifactItems', () => {
  it('describes where an artifact is filed, its size and its age', () => {
    const [item] = artifactItems(
      [
        {
          id: 'project:rpg:bench',
          name: 'Bench dashboard',
          scope: 'project',
          projectId: 'rpg',
          createdAt: '',
          updatedAt: '',
          fileCount: 3,
          size: 4096,
          modified: '2026-11-16T10:00:00Z',
          path: '/x',
          href: '/api/artifacts/a/t/',
        },
      ],
      new Date('2026-11-16T12:00:00Z'),
    );
    expect(item.label).toBe('$(folder-library) Bench dashboard');
    expect(item.description).toBe('rpg · 3 files · 4.0 KB · updated 2 h ago');
  });

  it('words ages', () => {
    const now = new Date('2026-11-16T12:00:00Z');
    expect(relativeTime('2026-11-16T11:59:50Z', now)).toBe('just now');
    expect(relativeTime('2026-11-16T11:30:00Z', now)).toBe('30 min ago');
    expect(relativeTime('2026-11-12T12:00:00Z', now)).toBe('4 days ago');
  });
});

describe('describeAgentStatus', () => {
  it('names the CLI, the account and each usage window', () => {
    const report: AgentStatusReport = {
      auth: {
        provider: 'claude-code',
        binary: { found: true, version: '2.1.0' },
        authenticated: true,
        account: { email: 'me@example.com', plan: 'max' },
        checkedAt: '',
      },
      usage: { provider: 'claude-code', available: true, windows: [{ label: '5 h', percent: 41.6 }], fetchedAt: '' },
    };
    expect(describeAgentStatus(report)).toEqual(['CLI: 2.1.0', 'Signed in as me@example.com · max', '5 h: 42% used']);
  });

  it('says when it is not signed in or not found', () => {
    const lines = describeAgentStatus({
      auth: { provider: 'codex', binary: { found: false, error: 'ENOENT' }, authenticated: false, checkedAt: '' },
    });
    expect(lines).toEqual(['CLI not found: ENOENT', 'Not signed in']);
  });
});

describe('isNewBoot', () => {
  it('waits for a healthy answer from another boot', () => {
    expect(isNewBoot('b1', undefined)).toBe(false);
    expect(isNewBoot('b1', { status: 'ok', bootId: 'b1' })).toBe(false);
    expect(isNewBoot('b1', { status: 'ok', bootId: 'b2' })).toBe(true);
  });
});

describe('fromWorkflowHistory', () => {
  it('shows a run the server no longer holds as interrupted when it was cut off, filed where it was', () => {
    const snapshot = fromWorkflowHistory({
      executionId: 'wf1',
      workflowPath: 'adversarial-review.json',
      status: 'running',
      title: 'Review',
      startTime: '2026-11-16T10:00:00Z',
      projectId: 'rpg',
      taskId: 'rpg:combat',
    });
    expect(snapshot).toMatchObject({ id: 'wf1', type: 'workflow', status: 'interrupted', title: 'Review', metadata: { projectId: 'rpg', taskId: 'rpg:combat' } });
    expect(fromWorkflowHistory({ executionId: 'w2', workflowPath: 'x', status: 'completed', startTime: '' }).status).toBe('completed');
  });
});
