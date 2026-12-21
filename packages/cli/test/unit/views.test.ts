import type { DiskStatus } from '@syndatis-agent/api-client';
import type { DashboardData, DashboardTask } from '@syndatis-agent/session-view';
import chalk from 'chalk';
import { beforeAll, describe, expect, it } from 'vitest';

import { buildDiskPatch } from '../../src/commands/disk';
import { buildMcpConfig } from '../../src/commands/mcp';
import { waitForNewBoot } from '../../src/commands/server';
import {
  ago,
  formatAgentStatus,
  formatDashboard,
  formatDisk,
  formatDuration,
  formatHardwareQueue,
  formatNativeDefault,
  resolveDashboardTask,
} from '../../src/lib/views';

beforeAll(() => {
  chalk.level = 0;
});

const now = new Date('2026-11-16T21:00:00.000Z');

function task(id: string, title: string, extra: Partial<DashboardTask> = {}): DashboardTask {
  return {
    id,
    title,
    kind: 'chat',
    projectId: 'p',
    taskId: 'p:default',
    status: 'running',
    state: 'running',
    lastActivityAt: '2026-11-16T20:57:00.000Z',
    summary: 'working on it',
    active: [],
    ...extra,
  };
}

const dashboard: DashboardData = {
  generatedAt: now.toISOString(),
  projects: [{ id: 'p', name: 'Agent', tasks: [{ id: 'p:default', name: 'Default' }] }],
  running: [
    task('sess_111_aaa', 'Port the CLI', { goal: { text: 'parity', state: 'on' }, active: [{ id: 'sess_222', title: 'reviewer', kind: 'claude-code', status: 'running', updatedAt: '' }] }),
    task('sess_112_bbb', 'Asks a question', { state: 'needs-input', status: 'waiting-input' }),
  ],
  paused: [
    task('sess_333_ccc', 'Benchmark sweep', {
      state: 'paused',
      status: 'interrupted',
      pause: { sessionId: 'sess_333_ccc', title: 'Benchmark sweep', kind: 'chat', projectId: 'p', taskId: 'p:default', pausedAt: '2026-11-16T19:00:00.000Z', reason: 'restart', stopped: [{ id: 'sess_444', title: 'bench run', kind: 'chat', status: 'interrupted', updatedAt: '' }] },
    }),
  ],
  timeline: { from: 0, to: 0, bucketMs: 300_000, lanes: [] },
};

describe('durations', () => {
  it('reads like a person would say it', () => {
    expect(formatDuration(30_000)).toBe('30 s');
    expect(formatDuration(3 * 60_000)).toBe('3 min');
    expect(formatDuration(67 * 60_000)).toBe('1 h 7 min');
    expect(formatDuration(52 * 3_600_000)).toBe('2 d 4 h');
    expect(ago('2026-11-16 20:55:00.000', now)).toBe('5 min ago');
    expect(ago('nonsense', now)).toBe('');
  });
});

describe('dashboard', () => {
  it('groups tasks by what they need, with goals, sub-sessions and pauses', () => {
    const text = formatDashboard(dashboard, now);
    expect(text.indexOf('Needs you (1)')).toBeLessThan(text.indexOf('Running (1)'));
    expect(text).toContain('Port the CLI  chat · running · 3 min ago');
    expect(text).toContain('Agent / Default · sess_111_aaa');
    expect(text).toContain('goal (on): "parity"');
    expect(text).toContain('1 running under it: reviewer (claude-code, running)');
    expect(text).toContain('paused 2 h ago by a server restart');
    expect(text).toContain('stopped under it: bench run');
  });

  it('says so when nothing runs', () => {
    expect(formatDashboard({ ...dashboard, running: [], paused: [] }, now)).toContain('Nothing is running or paused.');
  });

  it('finds a task by id, id prefix or title', () => {
    expect(resolveDashboardTask(dashboard, 'sess_333_ccc').title).toBe('Benchmark sweep');
    expect(resolveDashboardTask(dashboard, 'sess_112').title).toBe('Asks a question');
    expect(resolveDashboardTask(dashboard, 'benchmark').id).toBe('sess_333_ccc');
    expect(() => resolveDashboardTask(dashboard, 'sess_11')).toThrow('more than one task');
    expect(() => resolveDashboardTask(dashboard, 'nothing like it')).toThrow('no running or paused task');
  });
});

describe('disk', () => {
  const status: DiskStatus = {
    enabled: true,
    checkedAt: '2026-11-16T20:58:00.000Z',
    config: { enabled: true, thresholdPercent: 5, checkMinutes: 5, paths: [], workingDirectories: true, kinds: ['build-trees'], minAgeMinutes: 60, cooldownMinutes: 60 },
    disks: [
      { device: '66309', mount: '/', paths: [], totalBytes: 1000 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, freePercent: 4, low: true },
      { device: '2049', mount: '/mnt/data', paths: [], totalBytes: 0, freeBytes: 0, freePercent: 50, low: false },
    ],
    cleanups: [{ device: '66309', mount: '/', trigger: 'auto', startedAt: '2026-11-16T20:00:00.000Z', sessionId: 'exec_1', status: 'completed' }],
  };

  it('marks a low disk and lists cleanups and settings', () => {
    const text = formatDisk(status, now);
    expect(text).toContain('alert below 5% free, every 5 min');
    expect(text).toMatch(/\/ +4\.0% free \(40\.0 GB of 1000\.0 GB\)  LOW/);
    expect(text).toContain('auto  completed  exec_1');
    expect(text).toContain('a cleanup may remove: build-trees');
    expect(text).toContain('cleanup runs on: the default connection');
  });

  it('builds a settings change from flags, sending only what was given', () => {
    expect(buildDiskPatch({})).toEqual({});
    expect(buildDiskPatch({ threshold: '7.5', disable: true, kinds: 'build-trees, scratch-logs', connection: 'default', workingDirs: false })).toEqual({
      thresholdPercent: 7.5,
      enabled: false,
      kinds: ['build-trees', 'scratch-logs'],
      connectionId: null,
      workingDirectories: false,
    });
    expect(buildDiskPatch({ clearPaths: true })).toEqual({ paths: [] });
    expect(() => buildDiskPatch({ kinds: 'everything' })).toThrow('unknown kind(s) everything');
    expect(() => buildDiskPatch({ threshold: 'lots' })).toThrow('--threshold must be a number');
    expect(() => buildDiskPatch({ enable: true, disable: true })).toThrow('cannot go together');
  });
});

describe('hardware queue and connections', () => {
  it('names holders and waiters by their session titles', () => {
    const text = formatHardwareQueue([
      {
        resource: 'gpu',
        capacity: 1,
        inUse: 1,
        holders: [{ id: 'hq1', resource: 'gpu', sessionId: 'sess_a', slots: 1, label: 'bench', acquiredAt: '', title: 'LTX run', heldMs: 67 * 60_000 }],
        waiters: [{ sessionId: 'sess_b', resource: 'gpu', slots: 1, position: 1, waitingMs: 120_000, title: 'Tests' }],
      },
      { resource: 'npu', capacity: 1, inUse: 0, holders: [], waiters: [] },
    ]);
    expect(text).toContain('gpu  1 of 1 slot in use');
    expect(text).toContain('held by "LTX run" sess_a for 1 h 7 min · bench');
    expect(text).toContain('waiting #1: "Tests" sess_b for 2 min');
    expect(text).toMatch(/npu .*\n {2}free/);
    expect(formatHardwareQueue([])).toBe('Nothing has been queued for a resource since the server started.\n');
  });

  it('says what the default native connection is and why', () => {
    expect(formatNativeDefault({ id: null, effectiveId: 'mistral', source: 'first-active' })).toContain('mistral — the first active text connection on disk');
    expect(formatNativeDefault({ id: null, effectiveId: null, source: 'none' })).toContain('No default native connection');
  });

  it('waits for a new boot id after a restart', async () => {
    const boots = ['old', 'old', 'new'];
    const client = { getHealth: async () => ({ status: 'ok', bootId: boots.shift() }) };
    await expect(waitForNewBoot(client, 'old', 1_000, 1)).resolves.toMatchObject({ bootId: 'new' });
    await expect(waitForNewBoot({ getHealth: async () => ({ status: 'ok', bootId: 'old' }) }, 'old', 20, 5)).rejects.toThrow('did not come back');
  });
});

describe('agent status', () => {
  const base = { binary: { found: true, version: '1.0' }, checkedAt: '' };
  it('words Antigravity and Mistral Agents by what they need, not as a Claude Code sign-in', () => {
    expect(formatAgentStatus('ag', { auth: { ...base, provider: 'antigravity', authenticated: false } })).toContain('not signed in: run agy in a terminal on the server to sign in');
    expect(formatAgentStatus('ma', { auth: { ...base, provider: 'mistral-agents', authenticated: true } })).toMatch(/CLI: found 1\.0\n {2}signed in/);
    expect(formatAgentStatus('ma', { auth: { ...base, provider: 'mistral-agents', binary: { found: false, error: 'vibe-acp is not on PATH.' }, authenticated: false, error: 'Mistral Vibe is not signed in. Sign in from the Mistral Agents connection, then try again.' } })).toMatch(/CLI: not found: vibe-acp is not on PATH\.\n {2}not signed in: Mistral Vibe is not signed in\. Sign in from the Mistral Agents connection, then try again\./);
    expect(formatAgentStatus('cc', { auth: { ...base, provider: 'claude-code', authenticated: true } })).toMatch(/CLI: found 1\.0\n {2}signed in/);
  });
});

describe('MCP entries from flags', () => {
  it('builds a stdio entry, merging onto an existing one', () => {
    const config = buildMcpConfig(
      { name: 'files', command: 'node', args: ['old.js'], env: { A: '1' } },
      { arg: ['server.js', '--root', '/w'], env: ['B=2'], ability: ['file:read=read_file, list_dir'] },
    );
    expect(config).toEqual({
      name: 'files',
      command: 'node',
      args: ['server.js', '--root', '/w'],
      env: { A: '1', B: '2' },
      abilities: { 'file:read': ['read_file', 'list_dir'] },
    });
  });

  it('checks what each transport needs', () => {
    expect(buildMcpConfig({}, { name: 'remote', type: 'http', url: 'https://x/mcp', header: ['Authorization=Bearer ${TOKEN}'] })).toMatchObject({
      type: 'http',
      url: 'https://x/mcp',
      headers: { Authorization: 'Bearer ${TOKEN}' },
    });
    expect(() => buildMcpConfig({}, { name: 'remote', type: 'sse' })).toThrow('needs --url');
    expect(() => buildMcpConfig({}, { name: 'local' })).toThrow('needs --command');
    expect(() => buildMcpConfig({}, { command: 'x' })).toThrow('needs a name');
    expect(() => buildMcpConfig({}, { name: 'x', type: 'ws' })).toThrow('--type must be');
    expect(() => buildMcpConfig({}, { name: 'x', command: 'y', env: ['NOEQUALS'] })).toThrow('KEY=VALUE');
  });
});
