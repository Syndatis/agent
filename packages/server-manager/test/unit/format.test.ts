import { describe, expect, it } from 'vitest';

import {
  availableActions,
  formatDate,
  formatUptime,
  maskKey,
  stateDetail,
  stateLabel,
} from '../../src/format';
import type { Health, ServerState, Status } from '../../src/types';

const health: Health = {
  status: 'ok',
  pid: 1234,
  startedAt: '2026-09-11T12:00:00.000Z',
  uptimeSeconds: 8040,
  version: '1.0.0',
  host: '127.0.0.1',
  port: 4040,
  managed: true,
};

function status(state: ServerState, overrides: Partial<Status> = {}): Status {
  return {
    state,
    url: 'http://127.0.0.1:4040',
    health: state === 'running' || state === 'adopted' ? health : null,
    message: null,
    logFile: '/home/user/.synagent/logs/server.log',
    canStart: true,
    reclaimed: false,
    ...overrides,
  };
}

describe('formatUptime', () => {
  it('scales the unit to the magnitude', () => {
    expect(formatUptime(45)).toBe('45s');
    expect(formatUptime(540)).toBe('9m');
    expect(formatUptime(8040)).toBe('2h 14m');
  });

  it('renders a whole hour without dropping the minutes', () => {
    expect(formatUptime(3600)).toBe('1h 0m');
  });

  it('refuses nonsense rather than rendering NaN', () => {
    expect(formatUptime(Number.NaN)).toBe('—');
    expect(formatUptime(-1)).toBe('—');
  });
});

describe('maskKey', () => {
  it('keeps enough of a long key to identify it', () => {
    const key = 'a'.repeat(60) + 'beef';
    expect(maskKey(key)).toBe('aaaaaaaa…beef');
  });

  it('leaves a short value alone rather than masking it to nothing', () => {
    expect(maskKey('short')).toBe('short');
    expect(maskKey('a'.repeat(14))).toBe('a'.repeat(14));
  });
});

describe('formatDate', () => {
  it('returns the input unchanged when it is not a date', () => {
    expect(formatDate('not a date')).toBe('not a date');
  });

  it('renders a real timestamp as something other than the raw ISO string', () => {
    const rendered = formatDate('2026-09-11T12:00:00.000Z');
    expect(rendered).not.toBe('2026-09-11T12:00:00.000Z');
    expect(rendered).toContain('2026');
  });
});

describe('stateLabel', () => {
  it('distinguishes a server we own from one we merely see', () => {
    expect(stateLabel('running')).toBe('Running');
    expect(stateLabel('adopted')).toBe('Running (started elsewhere)');
  });

  it('covers every state', () => {
    const states: ServerState[] = ['stopped', 'starting', 'running', 'adopted', 'failed'];
    for (const state of states) {
      expect(stateLabel(state)).not.toBe('');
    }
  });
});

describe('stateDetail', () => {
  it('puts a failure message above everything else', () => {
    const failed = status('failed', { message: 'The server exited during startup (exit status: 1).' });
    expect(stateDetail(failed)).toBe('The server exited during startup (exit status: 1).');
  });

  it('summarises a live server from its health payload', () => {
    expect(stateDetail(status('running'))).toBe('pid 1234 · up 2h 14m · server v1.0.0');
  });

  it('flags a server reclaimed from a manager that died', () => {
    const detail = stateDetail(status('running', { reclaimed: true }));
    expect(detail).toContain('pid 1234');
    expect(detail).toContain('reclaimed');
  });

  it('explains why Start is unavailable when nothing is built', () => {
    const detail = stateDetail(status('stopped', { canStart: false }));
    expect(detail).toContain('workspace folder');
    expect(detail).toContain('pnpm build');
  });

  it('names the address when it is simply not running', () => {
    expect(stateDetail(status('stopped'))).toContain('http://127.0.0.1:4040');
  });
});

describe('availableActions', () => {
  it('offers Start only when nothing is up and a checkout exists', () => {
    expect(availableActions(status('stopped')).start).toBe(true);
    expect(availableActions(status('stopped', { canStart: false })).start).toBe(false);
    expect(availableActions(status('running')).start).toBe(false);
    expect(availableActions(status('adopted')).start).toBe(false);
  });

  it('never offers to stop or restart a server someone else started', () => {
    const adopted = availableActions(status('adopted'));
    expect(adopted.stop).toBe(false);
    expect(adopted.restart).toBe(false);
  });

  it('offers stop and restart for our own server', () => {
    const running = availableActions(status('running'));
    expect(running.stop).toBe(true);
    expect(running.restart).toBe(true);
  });

  it('treats restart of a stopped server as a start', () => {
    expect(availableActions(status('stopped')).restart).toBe(true);
  });
});
