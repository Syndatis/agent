import { createServer } from 'node:net';
import path from 'node:path';

import express from 'express';
import request from 'supertest';

import { createHealthRouter } from '../../../src/routes/healthRoutes.js';
import { createSystemRouter } from '../../../src/routes/systemRoutes.js';
import { bootIdentity } from '../../../src/server/boot.js';
import { qualifyingRestartPauses, resumeAfterRestart } from '../../../src/services/restart-resume.js';
import {
  RestartError, SUPERVISED_RESTART_EXIT_CODE, ServerRestart, adoptRestartSupervisor, adoptSystemdInvocation,
  awaitRestartHandoff, checksEnvironment, findLaunchdJob, launchdJobPid, selectRestartMethod, verifyReload,
} from '../../../src/services/ServerRestart.js';

test('selects the actual cgroup unit, plain reexec, and the isolated scratch override', () => {
  const cgroup = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/example.service';
  expect(selectRestartMethod({ INVOCATION_ID: 'invocation' }, cgroup)).toEqual({ method: 'systemd', unit: 'example.service' });
  expect(selectRestartMethod({}, '0::/user.slice/app.slice/terminal.scope')).toEqual({ method: 'reexec' });
  expect(selectRestartMethod({ SYNDATIS_RESTART_METHOD: 'reexec' }, cgroup)).toEqual({ method: 'reexec' });
  expect(() => selectRestartMethod({ INVOCATION_ID: 'unknown' }, '')).toThrow('Cannot identify');
});

test('a process systemd did not start itself never restarts the unit it happens to run in', () => {
  // A scratch server an agent starts from the live one: the unit's cgroup, no INVOCATION_ID (taken at boot).
  const live = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/syndatis-agent.service';
  expect(selectRestartMethod({}, live)).toEqual({ method: 'reexec' });
  // A server started from an editor's terminal inherits the editor unit's id and cgroup.
  const editor = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/code-server.service';
  expect(selectRestartMethod({ INVOCATION_ID: 'editor', TERM: 'xterm-256color' }, editor)).toEqual({ method: 'reexec' });
});

test('a supervised server exits for its supervisor, whatever unit or override it also has', () => {
  const cgroup = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/example.service';
  expect(selectRestartMethod({ SYNDATIS_RESTART_SUPERVISED: '1', SYNDATIS_RESTART_METHOD: 'reexec' }, cgroup)).toEqual({ method: 'supervisor' });
  expect(selectRestartMethod({ SYNDATIS_RESTART_SUPERVISED: '1', INVOCATION_ID: 'invocation' }, cgroup)).toEqual({ method: 'supervisor' });
  expect(selectRestartMethod({ SYNDATIS_RESTART_SUPERVISED: '0', INVOCATION_ID: 'invocation' }, cgroup)).toEqual({ method: 'systemd', unit: 'example.service' });
});

test('a launchd job restarts through launchd, unless a supervisor or the reexec override says otherwise', () => {
  const target = 'gui/501/com.example.agent';
  expect(selectRestartMethod({}, '', target)).toEqual({ method: 'launchd', target });
  expect(selectRestartMethod({ SYNDATIS_RESTART_METHOD: 'reexec' }, '', target)).toEqual({ method: 'reexec' });
  expect(selectRestartMethod({ SYNDATIS_RESTART_SUPERVISED: '1' }, '', target)).toEqual({ method: 'supervisor' });
});

test('the launchd job counts only when launchd reports this very process as its pid', async () => {
  const printed = (pid: number) => ({
    exitCode: 0,
    output: 'gui/501/com.example.agent = {\n\tactive count = 1\n\tstate = running\n\tendpoints = {\n\t\tpid = 1\n\t}\n\tpid = ' + pid + '\n}\n',
  });
  expect(launchdJobPid(printed(42).output)).toBe(42);
  expect(launchdJobPid('state = not running')).toBeUndefined();
  const calls: string[][] = [];
  const run = async (args: string[]) => { calls.push(args); return printed(42); };
  expect(await findLaunchdJob('com.example.agent', 42, 501, run)).toBe('gui/501/com.example.agent');
  // A scratch server started from the job's shell inherits its label but is another process.
  expect(await findLaunchdJob('com.example.agent', 43, 501, run)).toBeUndefined();
  // Terminal sets XPC_SERVICE_NAME=0.
  calls.length = 0;
  expect(await findLaunchdJob('0', 42, 501, run)).toBeUndefined();
  expect(await findLaunchdJob(undefined, 42, 501, run)).toBeUndefined();
  expect(calls).toEqual([]);
  // A job in the background user domain (an SSH login) is found there.
  const user = async (args: string[]) => args[1]?.startsWith('user/') ? printed(42) : { exitCode: 113, output: 'Could not find service' };
  expect(await findLaunchdJob('com.example.agent', 42, 501, user)).toBe('user/501/com.example.agent');
});

test('a launchd restart checks first, shuts down, has launchd start the job again and exits with 0', async () => {
  const steps: string[] = [];
  const exited = new Promise<number>((resolve) => {
    const restart = new ServerRestart(async () => { steps.push('shutdown'); }, {
      verify: async () => { steps.push('verify'); },
      findLaunchdJob: async () => 'gui/501/com.example.agent',
      relaunchLaunchdJob: (target) => { steps.push('relaunch ' + target); },
      exit: (code) => { steps.push(`exit ${code}`); resolve(code); },
    });
    void restart.prepare().then((planned) => {
      expect(planned).toMatchObject({ method: 'launchd', bootId: bootIdentity.bootId });
      steps.push('prepared');
      planned.commit();
      planned.commit();
    });
  });
  expect(await exited).toBe(0);
  expect(steps).toEqual(['verify', 'prepared', 'shutdown', 'relaunch gui/501/com.example.agent', 'exit 0']);
});

test('a systemd restart shuts down gracefully before arming the systemd-run timer', async () => {
  const steps: string[] = [];
  const commands: string[][] = [];
  const exited = new Promise<number>((resolve) => {
    const restart = new ServerRestart(async () => { steps.push('shutdown'); }, {
      verify: async () => { steps.push('verify'); },
      env: () => ({ INVOCATION_ID: 'invocation' }),
      cgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/example.service',
      runCommand: async (command, args) => {
        steps.push('systemd-run');
        commands.push([command, ...args]);
        return { exitCode: 0, output: '' };
      },
      exit: (code) => { steps.push(`exit ${code}`); resolve(code); },
    });
    void restart.prepare().then((planned) => {
      expect(planned).toMatchObject({ method: 'systemd', bootId: bootIdentity.bootId });
      steps.push('prepared');
      planned.commit();
      planned.commit();
    });
  });
  expect(await exited).toBe(0);
  expect(steps).toEqual(['verify', 'prepared', 'shutdown', 'systemd-run', 'exit 0']);
  expect(commands[0][0]).toBe('systemd-run');
  expect(commands[0]).toContain('systemctl');
  expect(commands[0]).toContain('example.service');
});

test('a failed systemd timer arm exits 1 after the graceful shutdown', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const steps: string[] = [];
  const exited = new Promise<number>((resolve) => {
    const restart = new ServerRestart(async () => { steps.push('shutdown'); }, {
      verify: async () => {},
      env: () => ({ INVOCATION_ID: 'invocation' }),
      cgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/example.service',
      runCommand: async () => { steps.push('systemd-run'); return { exitCode: 1, output: 'no timer' }; },
      exit: (code) => { steps.push(`exit ${code}`); resolve(code); },
    });
    void restart.prepare().then((planned) => planned.commit());
  });
  try {
    expect(await exited).toBe(1);
    expect(steps).toEqual(['shutdown', 'systemd-run', 'exit 1']);
  } finally {
    error.mockRestore();
  }
});

test('the restart checks find pnpm next to node when PATH lacks it', () => {
  expect(checksEnvironment({ PATH: '/usr/bin:/bin' }, '/opt/node/bin/node').PATH).toBe(['/opt/node/bin', '/usr/bin:/bin'].join(path.delimiter));
  expect(checksEnvironment({}, '/opt/node/bin/node').PATH).toBe('/opt/node/bin');
});

test('a supervised restart checks first, spawns nothing, shuts down and exits with 75', async () => {
  const env: NodeJS.ProcessEnv = { SYNDATIS_RESTART_SUPERVISED: '1' };
  adoptRestartSupervisor(env);
  expect(env).toEqual({});
  const steps: string[] = [];
  const exited = new Promise<number>((resolve) => {
    const restart = new ServerRestart(async () => { steps.push('shutdown'); }, {
      verify: async () => { steps.push('verify'); },
      exit: (code) => { steps.push(`exit ${code}`); resolve(code); },
    });
    void restart.prepare().then((planned) => {
      expect(planned).toMatchObject({ method: 'supervisor', bootId: bootIdentity.bootId });
      steps.push('prepared');
      planned.commit();
      planned.commit();
    });
  });
  try {
    expect(await exited).toBe(SUPERVISED_RESTART_EXIT_CODE);
    expect(steps).toEqual(['verify', 'prepared', 'shutdown', `exit ${SUPERVISED_RESTART_EXIT_CODE}`]);
  } finally {
    adoptRestartSupervisor({});
  }
});

test('a supervised restart exits for its supervisor after a failed shutdown too, and a cancel frees the slot', async () => {
  adoptRestartSupervisor({ SYNDATIS_RESTART_SUPERVISED: '1' });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const exit = vi.fn();
    const restart = new ServerRestart(async () => { throw new Error('store busy'); }, { verify: async () => {}, exit });
    const first = await restart.prepare();
    await expect(restart.prepare()).rejects.toMatchObject({ status: 409 });
    first.cancel();
    first.commit();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exit).not.toHaveBeenCalled();
    const exited = new Promise<number>((resolve) => exit.mockImplementation(resolve));
    (await restart.prepare()).commit();
    expect(await exited).toBe(SUPERVISED_RESTART_EXIT_CODE);
    expect(error).toHaveBeenCalled();
  } finally {
    error.mockRestore();
    adoptRestartSupervisor({});
  }
});

test('a replacement names the boot it took over from in /api/health', async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => resolve(free));
    });
  });
  const send = process.send;
  process.env.SYNDATIS_RESTART_HANDOFF = 'old-boot';
  process.send = ((message: unknown) => {
    if (message === 'ready') setImmediate(() => process.emit('message', 'takeover', undefined));
    return true;
  }) as typeof process.send;
  try {
    await awaitRestartHandoff(port, '127.0.0.1');
    expect(process.env.SYNDATIS_RESTART_HANDOFF).toBeUndefined();
    const app = express().use('/api/health', createHealthRouter({ host: '127.0.0.1', port, version: 'test' }));
    const health = await request(app).get('/api/health');
    expect(health.body).toMatchObject({ bootId: bootIdentity.bootId, previousBootId: 'old-boot' });
  } finally {
    process.send = send;
    delete process.env.SYNDATIS_RESTART_HANDOFF;
    delete bootIdentity.previousBootId;
  }
});

test('the boot takes INVOCATION_ID out of the environment children inherit', () => {
  const env: NodeJS.ProcessEnv = { INVOCATION_ID: 'abc', PATH: '/bin' };
  adoptSystemdInvocation(env);
  expect(env).toEqual({ PATH: '/bin' });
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
