import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import express from 'express';
import request from 'supertest';

import { createUpdatesRouter } from '../../../src/routes/updatesRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { RestartError } from '../../../src/services/ServerRestart.js';
import {
  DEFAULT_UPDATE_CONFIG, repositoryKey, runProcess, UpdateWatch, validateUpdateConfig, type ProcessRunner,
} from '../../../src/services/UpdateWatch.js';

vi.mock('../../../src/routes/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' }).trim();

let dir: string;
let upstream: string;
let author: string;
let checkout: string;

function commit(repo: string, file: string, subject: string): string {
  writeFileSync(join(repo, file), subject + '\n');
  git(repo, 'add', file);
  git(repo, 'commit', '--quiet', '-m', subject);
  return git(repo, 'rev-parse', 'HEAD');
}

/** Pushes `subjects` as new upstream commits, as another developer would. */
function upstreamCommits(...subjects: string[]): string {
  for (const subject of subjects) commit(author, `${subject.replace(/\W+/g, '-')}.txt`, subject);
  git(author, 'push', '--quiet', 'origin', 'main');
  return git(author, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  const root = resolve('../../.synagent/scratch/update-watch');
  mkdirSync(root, { recursive: true });
  dir = mkdtempSync(root + '/case-');
  upstream = join(dir, 'upstream.git');
  author = join(dir, 'author');
  checkout = join(dir, 'checkout');
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', upstream);
  git(dir, 'clone', '--quiet', upstream, author);
  git(author, 'checkout', '--quiet', '-b', 'main');
  commit(author, 'README.md', 'first');
  git(author, 'push', '--quiet', 'origin', 'main');
  git(dir, 'clone', '--quiet', '--branch', 'main', upstream, checkout);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

interface Harness {
  watch: UpdateWatch;
  steps: string[][];
  restart: { prepare: ReturnType<typeof vi.fn>; commit: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
  busy: { count: number };
  stateFile: string;
}

function harness(options: { config?: object; fail?: Record<string, number>; prepare?: () => Promise<unknown> } = {}): Harness {
  const configFile = join(dir, 'updates.json');
  const stateFile = join(dir, 'update-watch.json');
  writeFileSync(configFile, JSON.stringify({ repository: `file://${upstream}`, ...options.config }));
  const steps: string[][] = [];
  const commitRestart = vi.fn();
  const cancel = vi.fn();
  const restart = {
    prepare: vi.fn(options.prepare ?? (async () => ({ commit: commitRestart, cancel }))),
    commit: commitRestart, cancel,
  };
  // git runs for real; pnpm is only recorded, failing where the test says.
  const run: ProcessRunner = async (command, args, cwd, timeoutMs) => {
    if (command === 'git') return runProcess(command, args, cwd, timeoutMs);
    steps.push([command, ...args]);
    const code = options.fail?.[args[0]] ?? 0;
    return { exitCode: code, output: code ? `${args[0]} broke` : '' };
  };
  const busy = { count: 0 };
  const watch = new UpdateWatch({ restart: restart as never, busy: () => busy.count, root: checkout, configFile, stateFile, run, scheduled: false });
  return { watch, steps, restart, busy, stateFile };
}

const settled = async (h: Harness) => {
  await vi.waitFor(() => {
    const state = h.watch.status().update?.state;
    expect(['restarting', 'failed', 'done']).toContain(state);
    if (state === 'restarting') expect(h.restart.commit).toHaveBeenCalled();
  }, { timeout: 10_000 });
  return h.watch.status().update!;
};

describe('repository addresses', () => {
  test('one repository reads the same in every URL form', () => {
    const key = 'github.com/syndatis/agent';
    for (const url of ['https://github.com/Syndatis/agent', 'https://github.com/Syndatis/agent.git', 'git@github.com:Syndatis/agent.git', 'ssh://git@github.com/Syndatis/agent', 'https://github.com/Syndatis/agent/']) {
      expect(repositoryKey(url), url).toBe(key);
    }
    expect(repositoryKey('/srv/repos/agent.git')).toBe(repositoryKey('file:///srv/repos/agent'));
    for (const junk of ['', 'agent', 'ftp://example.com/x', 'https://github.com']) expect(repositoryKey(junk), junk).toBeUndefined();
  });

  test('settings are checked field by field and start with watching off', () => {
    expect(DEFAULT_UPDATE_CONFIG).toMatchObject({ watch: false, autoUpdate: false, repository: 'https://github.com/Syndatis/agent', branch: 'main' });
    expect(validateUpdateConfig({ watch: true, checkMinutes: 10 })).toMatchObject({ watch: true, checkMinutes: 10, autoUpdate: false });
    expect(() => validateUpdateConfig({ checkMinutes: 1 })).toThrow('5 to 1440');
    expect(() => validateUpdateConfig({ branch: '--upload-pack=x' })).toThrow('branch');
    expect(() => validateUpdateConfig({ branch: 'a..b' })).toThrow('branch');
    expect(() => validateUpdateConfig({ repository: 'nowhere' })).toThrow('git URL');
    expect(() => validateUpdateConfig({ restart: true })).toThrow('Unknown update setting: restart');
  });
});

describe('UpdateWatch', () => {
  test('a check names the upstream commits the running server lacks, newest first', async () => {
    const h = harness();
    expect((await h.watch.check()).behind).toBe(0);
    const tip = upstreamCommits('second', 'third');
    const status = await h.watch.check();
    expect(status).toMatchObject({ remote: 'origin', checkoutBranch: 'main', upstream: tip, behind: 2, diverged: false, dirty: false });
    expect(status.commits.map((c) => c.subject)).toEqual(['third', 'second']);
    expect(status.update).toBeUndefined();
    expect(h.steps).toEqual([]);
  });

  test('an update fast-forwards, installs, builds and restarts; the next boot reports it done', async () => {
    const h = harness();
    const tip = upstreamCommits('second');
    expect((await h.watch.updateNow()).update).toMatchObject({ trigger: 'manual', state: 'updating' });
    expect(await settled(h)).toMatchObject({ state: 'restarting', to: tip, step: 'Restarting' });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(tip);
    expect(h.steps).toEqual([['pnpm', 'install', '--frozen-lockfile'], ['pnpm', 'build']]);
    expect(h.restart.prepare).toHaveBeenCalledWith(false);
    expect(h.restart.commit).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(h.stateFile, 'utf8')).lastRun).toMatchObject({ state: 'restarting', to: tip });

    // The replacement boots on the new commit.
    const next = harness();
    await next.watch.init();
    expect(next.watch.status()).toMatchObject({ running: tip, update: { state: 'done', to: tip } });
    await expect(next.watch.updateNow()).rejects.toThrow('already runs the newest');
  });

  test('the web bundle is rebuilt when the server serves one', async () => {
    mkdirSync(join(checkout, 'packages', 'server', 'public'), { recursive: true });
    const h = harness();
    upstreamCommits('second');
    await h.watch.updateNow();
    await settled(h);
    expect(h.steps.at(-1)).toEqual(['pnpm', 'desktop:web:build']);
  });

  test('a failed step stops the update with its output; the old server keeps running', async () => {
    const h = harness({ fail: { build: 2 } });
    upstreamCommits('second');
    await h.watch.updateNow();
    expect(await settled(h)).toMatchObject({ state: 'failed', step: 'Building', output: 'build broke', error: expect.stringContaining('exit 2') });
    expect(h.restart.prepare).not.toHaveBeenCalled();
  });

  test('restart checks that refuse are reported with their output', async () => {
    const h = harness({ prepare: async () => { throw new RestartError('Restart refused: pnpm --filter @syndatis-agent/server check-types failed.', 422, { exitCode: 2, output: 'TS2305' }); } });
    upstreamCommits('second');
    await h.watch.updateNow();
    expect(await settled(h)).toMatchObject({ state: 'failed', step: 'Restarting', output: 'TS2305' });
  });

  test('an automatic update waits for running sessions, and one that failed is not tried again for the same commit', async () => {
    const h = harness({ config: { autoUpdate: true }, fail: { install: 1 } });
    upstreamCommits('second');
    h.busy.count = 2;
    expect(await h.watch.check()).toMatchObject({ behind: 1, waitingFor: 2 });
    expect(h.watch.status().update).toBeUndefined();
    h.busy.count = 0;
    expect((await h.watch.check()).update).toMatchObject({ trigger: 'auto' });
    expect(await settled(h)).toMatchObject({ state: 'failed', step: 'Installing dependencies' });
    const failedAt = h.watch.status().update!.startedAt;
    await h.watch.check();
    expect(h.watch.status().update!.startedAt).toBe(failedAt);
    // A newer upstream commit is a new chance.
    upstreamCommits('third');
    expect((await h.watch.check()).update).toMatchObject({ trigger: 'auto', state: 'updating' });
    await settled(h);
  });

  test('a checkout with commits of its own is never merged', async () => {
    const h = harness({ config: { autoUpdate: true } });
    commit(checkout, 'local.txt', 'local work');
    upstreamCommits('second');
    expect(await h.watch.check()).toMatchObject({ behind: 1, diverged: true });
    expect(h.watch.status().update).toBeUndefined();
    await expect(h.watch.updateNow()).rejects.toThrow('cannot be fast-forwarded');
  });

  test('a checkout on another branch is not moved', async () => {
    const h = harness();
    git(checkout, 'checkout', '--quiet', '-b', 'feature');
    upstreamCommits('second');
    await h.watch.updateNow();
    expect(await settled(h)).toMatchObject({ state: 'failed', step: 'Merging', error: expect.stringContaining('branch feature') });
  });

  test('a checkout with no remote for the repository says how to add one', async () => {
    const h = harness({ config: { repository: 'https://github.com/Syndatis/agent' } });
    expect((await h.watch.check()).error).toContain('git remote add upstream https://github.com/Syndatis/agent');
  });

  describe('a checkout with a package the repository does not track', () => {
    const lockfile = () => readFileSync(join(checkout, 'pnpm-lock.yaml'), 'utf8');
    const copy = () => join(dir, 'pnpm-lock.before-update.yaml');
    const push = () => { git(author, 'push', '--quiet', 'origin', 'main'); return git(author, 'rev-parse', 'HEAD'); };

    /** As a server with a private extension has it: the package ignored, and listed in the lockfile. */
    function withLocalPackage(): void {
      writeFileSync(join(author, '.gitignore'), 'packages/private/\n');
      writeFileSync(join(author, 'pnpm-lock.yaml'), 'lock v1\n');
      mkdirSync(join(author, 'packages', 'core'), { recursive: true });
      writeFileSync(join(author, 'packages', 'core', 'package.json'), '{}\n');
      git(author, 'add', '.');
      git(author, 'commit', '--quiet', '-m', 'workspace');
      push();
      git(checkout, 'pull', '--quiet', '--ff-only');
      mkdirSync(join(checkout, 'packages', 'private'), { recursive: true });
      writeFileSync(join(checkout, 'packages', 'private', 'package.json'), '{}\n');
      writeFileSync(join(checkout, 'pnpm-lock.yaml'), 'lock v1\nprivate\n');
    }

    test('updates over an upstream lockfile change, keeping the local lockfile aside, and installs unfrozen', async () => {
      withLocalPackage();
      const h = harness();
      commit(author, 'pnpm-lock.yaml', 'lock v2');
      const tip = push();
      expect(await h.watch.check()).toMatchObject({ behind: 1, dirty: true, localPackages: ['packages/private'] });
      await h.watch.updateNow();
      expect(await settled(h)).toMatchObject({ state: 'restarting', to: tip });
      expect(lockfile()).toBe('lock v2\n');
      expect(readFileSync(copy(), 'utf8')).toBe('lock v1\nprivate\n');
      expect(h.steps[0]).toEqual(['pnpm', 'install', '--no-frozen-lockfile']);
    });

    test('keeps the local lockfile when the upstream leaves it alone', async () => {
      withLocalPackage();
      const h = harness();
      upstreamCommits('second');
      await h.watch.updateNow();
      expect(await settled(h)).toMatchObject({ state: 'restarting' });
      expect(lockfile()).toBe('lock v1\nprivate\n');
      expect(existsSync(copy())).toBe(false);
      expect(h.steps[0]).toEqual(['pnpm', 'install', '--no-frozen-lockfile']);
    });

    test('puts the local lockfile back when the merge is refused for another file', async () => {
      withLocalPackage();
      writeFileSync(join(checkout, 'README.md'), 'edited here\n');
      const h = harness();
      commit(author, 'README.md', 'edited upstream');
      commit(author, 'pnpm-lock.yaml', 'lock v2');
      push();
      await h.watch.updateNow();
      expect(await settled(h)).toMatchObject({ state: 'failed', step: 'Merging' });
      expect(lockfile()).toBe('lock v1\nprivate\n');
      expect(h.steps).toEqual([]);
    });

    test('without one, a changed lockfile is left alone and the install stays frozen', async () => {
      commit(author, 'pnpm-lock.yaml', 'lock v1');
      push();
      git(checkout, 'pull', '--quiet', '--ff-only');
      writeFileSync(join(checkout, 'pnpm-lock.yaml'), 'lock v1\nedited\n');
      const h = harness();
      commit(author, 'pnpm-lock.yaml', 'lock v2');
      push();
      await h.watch.updateNow();
      expect(await settled(h)).toMatchObject({ state: 'failed', step: 'Merging' });
      expect(lockfile()).toBe('lock v1\nedited\n');
      expect(h.watch.status().localPackages).toBeUndefined();
      expect(existsSync(copy())).toBe(false);
    });
  });

  test('the routes report, save settings, refuse bad ones and start an update', async () => {
    const h = harness();
    const app = express();
    app.use(express.json());
    app.use('/api/updates', createUpdatesRouter(h.watch));
    app.use(errorHandler);
    expect((await request(app).get('/api/updates')).body).toMatchObject({ config: { watch: false }, behind: 0 });
    expect((await request(app).put('/api/updates/config').send({ watch: true, checkMinutes: 15 })).body.config).toMatchObject({ watch: true, checkMinutes: 15 });
    expect((await request(app).put('/api/updates/config').send({ checkMinutes: 0 })).status).toBe(400);
    expect((await request(app).post('/api/updates/update').send({})).status).toBe(409);
    upstreamCommits('second');
    expect((await request(app).post('/api/updates/check').send({})).body.behind).toBe(1);
    expect((await request(app).post('/api/updates/update').send({})).status).toBe(202);
    await settled(h);
    expect(existsSync(h.stateFile)).toBe(true);
  });
});
