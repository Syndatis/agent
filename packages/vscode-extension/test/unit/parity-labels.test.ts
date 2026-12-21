/**
 * The small pure pieces of the parity commands: artifact rows, the CLI
 * sign-in summary, telling a new server boot apart, and a persisted workflow
 * run shown as a session.
 */
import type { AgentStatusReport } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { describeAgentStatus } from '../../src/commands/agent-login';
import { artifactItems } from '../../src/commands/artifacts';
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
          url: 'http://127.0.0.1:4040/api/artifacts/a/t/',
        },
      ],
      new Date('2026-11-16T12:00:00Z'),
    );
    expect(item.label).toBe('$(folder-library) Bench dashboard');
    expect(item.description).toBe('rpg · 3 files · 4.0 KB · updated 2 h ago');
  });

  it('says when an artifact\'s age cannot be read', () => {
    const [item] = artifactItems(
      [{ id: 'global:x', name: 'X', scope: 'global', createdAt: '', updatedAt: '', fileCount: 1, size: 10, modified: 'later', path: '/x', href: '/h', url: 'http://h/h' }],
      new Date('2026-11-16T12:00:00Z'),
    );
    expect(item.description).toContain('updated at an unknown time');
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

  it('points Antigravity at its terminal sign-in, and words Mistral Agents as a CLI with a sign-in', () => {
    expect(describeAgentStatus({
      auth: { provider: 'antigravity', binary: { found: true, version: '1.2.3' }, authenticated: false, checkedAt: '' },
    })).toEqual(['CLI: 1.2.3', 'Not signed in: sign in with agy in a terminal on the server']);
    expect(describeAgentStatus({
      auth: { provider: 'mistral-agents', binary: { found: true, version: '3.2.7' }, authenticated: true, checkedAt: '' },
    })).toEqual(['CLI: 3.2.7', 'Signed in']);
    expect(describeAgentStatus({
      auth: { provider: 'mistral-agents', binary: { found: false, error: 'vibe-acp is not on PATH.' }, authenticated: false, error: 'Mistral Vibe is not signed in. Sign in from the Mistral Agents connection, then try again.', checkedAt: '' },
    })).toEqual(['CLI not found: vibe-acp is not on PATH.', 'Not signed in: Mistral Vibe is not signed in. Sign in from the Mistral Agents connection, then try again.']);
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
