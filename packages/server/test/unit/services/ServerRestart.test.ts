import express from 'express';
import request from 'supertest';

import { createSystemRouter } from '../../../src/routes/systemRoutes.js';
import { qualifyingRestartPauses, resumeAfterRestart } from '../../../src/services/restart-resume.js';
import { RestartError, selectRestartMethod, verifyReload, type ServerRestart } from '../../../src/services/ServerRestart.js';

test('selects the actual cgroup unit, plain reexec, and the isolated scratch override', () => {
  const cgroup = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/example.service';
  expect(selectRestartMethod({ INVOCATION_ID: 'invocation' }, cgroup)).toEqual({ method: 'systemd', unit: 'example.service' });
  expect(selectRestartMethod({}, '0::/user.slice/app.slice/terminal.scope')).toEqual({ method: 'reexec' });
  expect(selectRestartMethod({ SYNDATIS_RESTART_METHOD: 'reexec' }, cgroup)).toEqual({ method: 'reexec' });
  expect(() => selectRestartMethod({ INVOCATION_ID: 'unknown' }, '')).toThrow('Cannot identify');
});

test('a failed build stops the gate before any subsequent checks or restart', async () => {
  const run = vi.fn(async (args: string[]) => args.includes('build') ? { exitCode: 2, output: 'type error' } : { exitCode: 0, output: '' });
  const restart = vi.fn();
  await expect(verifyReload(true, false, run).then(restart)).rejects.toMatchObject({ status: 422, result: { exitCode: 2, output: 'type error' } });
  expect(run).toHaveBeenCalledTimes(2);
  expect(restart).not.toHaveBeenCalled();
});

test('all gates precede restart; compiled servers also build the server', async () => {
  const run = vi.fn(async (_args: string[]) => ({ exitCode: 0, output: '' }));
  await verifyReload(true, true, run);
  expect(run.mock.calls.map((call) => call[0])).toEqual([
    ['--filter', '@syndatis-agent/core', 'check-types'],
    ['--filter', '@syndatis-agent/core', 'build', '--noEmitOnError'],
    ['--filter', '@syndatis-agent/server', 'check-types'],
    ['--filter', '@syndatis-agent/server', 'build'],
  ]);
});

const now = Date.now();
const pausedAt = new Date(now - 1000).toISOString();
const batch = { bootId: 'previous', pausedAt, ids: ['recent', 'user', 'old', 'replaced'] };
const records = [
  { sessionId: 'recent', record: { reason: 'restart', pausedAt } },
  { sessionId: 'user', record: { reason: 'user', pausedAt } },
  { sessionId: 'old', record: { reason: 'restart', pausedAt: new Date(now - 86400_000).toISOString() } },
  { sessionId: 'replaced', record: { reason: 'restart', pausedAt: new Date(now).toISOString() } },
  { sessionId: 'not-in-batch', record: { reason: 'restart', pausedAt } },
] as Parameters<typeof qualifyingRestartPauses>[1];

test('boot sweep qualifies only matching pauses from the previous shutdown within the window', () => {
  expect(qualifyingRestartPauses(batch, records, now)).toEqual(['recent', 'not-in-batch']);
  expect(qualifyingRestartPauses(batch, records, now + 86400_000)).toEqual([]);
  expect(qualifyingRestartPauses(null, records, now)).toEqual([]);
  expect(qualifyingRestartPauses({ ...batch, pausedAt: 'invalid' }, records, now)).toEqual([]);
});

test('boot sweep finds what a shutdown cut short saved, though its batch lists no ids yet', () => {
  // recordRestart stores the batch with no ids, saves each pause, then lists
  // them: a forced exit between the last two left a saved task unresumed.
  expect(qualifyingRestartPauses({ ...batch, ids: [] }, records, now)).toEqual(['recent', 'not-in-batch']);
});

test('boot sweep consumes its batch once, logs and skips failures', async () => {
  let state = JSON.stringify(batch);
  const store = {
    takeState: async () => { const value = state; state = ''; return value; },
    listPauses: async () => records,
  };
  const resume = vi.fn(async (_id: string) => { throw new Error('missing session'); });
  const env = { SYNDATIS_AUTO_RESUME_STAGGER_MS: '0' };
  await resumeAfterRestart(store as never, resume, new AbortController().signal, env);
  await resumeAfterRestart(store as never, resume, new AbortController().signal, env);
  expect(resume.mock.calls.map(([id]) => id)).toEqual(['recent', 'not-in-batch']);
});

test('restart routes require auth, return 202 before commit, and expose build failures', async () => {
  const old = process.env.SIDECAR_AUTH_TOKEN;
  process.env.SIDECAR_AUTH_TOKEN = 'restart-test';
  try {
    const commit = vi.fn();
    const prepare = vi.fn(async () => ({ scheduledAt: pausedAt, method: 'reexec', bootId: 'old', commit, cancel: vi.fn() }));
    const app = express().use(express.json()).use('/api/system', createSystemRouter({ prepare } as unknown as ServerRestart));
    expect((await request(app).post('/api/system/restart')).status).toBe(401);
    const response = await request(app).post('/api/system/restart').set('x-api-key', 'restart-test').send({});
    expect(response.status).toBe(202);
    expect(response.body.bootId).toBe('old');
    expect(commit).toHaveBeenCalledOnce();
    prepare.mockRejectedValueOnce(new RestartError('bad build', 422, { exitCode: 2, output: 'tail' }));
    const failed = await request(app).post('/api/system/reload').set('x-api-key', 'restart-test').send({});
    expect(failed.status).toBe(422);
    expect(failed.body).toMatchObject({ exitCode: 2, output: 'tail' });
    expect(commit).toHaveBeenCalledOnce();
  } finally {
    if (old === undefined) delete process.env.SIDECAR_AUTH_TOKEN;
    else process.env.SIDECAR_AUTH_TOKEN = old;
  }
});
