import type { ServerHealth } from '@syndatis-agent/api-client';
import { describe, expect, it, vi } from 'vitest';

import { ServerClient } from '../../src/lib/server-client';
import {
  DEFAULT_SERVER_URL,
  checkoutPaths,
  discoverServer,
  followRestart,
  keyFromEnvFile,
  synagentPaths,
  type CliServerClaim,
  type DiscoveryDeps,
} from '../../src/lib/server-discovery';

const HOME = '/home/u';
const ROOT = '/repo';
const paths = synagentPaths(HOME);
const checkout = checkoutPaths(ROOT);

interface World {
  files: Record<string, string>;
  /** URL → what /api/health answers, or a function of the attempt number. */
  servers: Record<string, ServerHealth | ((attempt: number) => ServerHealth | undefined)>;
  existing: Set<string>;
  running: Set<string>;
  alive: boolean;
  /** Tokens each URL accepts on an authenticated route. */
  accepts: Record<string, string>;
}

function fakeDeps(world: Partial<World> = {}, env: NodeJS.ProcessEnv = {}) {
  const w: World = { files: {}, servers: {}, existing: new Set(), running: new Set(), alive: true, accepts: {}, ...world };
  const attempts: Record<string, number> = {};
  const claims: Array<{ path: string; claim: CliServerClaim }> = [];
  const spawned: Array<{ command: string; args: string[]; options: { cwd: string; env: NodeJS.ProcessEnv; logFile?: string } }> = [];
  const logs: string[] = [];
  let clock = 0;
  let hex = 0;
  const deps: DiscoveryDeps = {
    env,
    home: HOME,
    workspaceRoot: ROOT,
    nodeBin: '/usr/bin/node',
    platform: 'linux',
    probe: vi.fn(async (url: string) => {
      attempts[url] = (attempts[url] ?? 0) + 1;
      const server = w.servers[url];
      return typeof server === 'function' ? server(attempts[url]) : server;
    }),
    readText: async (path) => w.files[path],
    writeClaim: vi.fn(async (path, claim) => {
      claims.push({ path, claim });
      w.files[path] = JSON.stringify(claim);
    }),
    exists: (path) => w.existing.has(path),
    processRunning: (name) => w.running.has(name),
    spawnDetached: vi.fn(async (command, args, options) => {
      spawned.push({ command, args, options });
      return 4242;
    }),
    isAlive: () => w.alive,
    tokenAccepted: vi.fn(async (url: string, token: string) => w.accepts[url] === token),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    randomHex: (bytes) => `${String(++hex).repeat(bytes * 2)}`.slice(0, bytes * 2),
    log: (text) => {
      logs.push(text);
    },
  };
  return { deps, claims, spawned, logs, world: w };
}

const health = (extra: Partial<ServerHealth> = {}): ServerHealth => ({ status: 'ok', pid: 100, bootId: 'boot-1', ...extra });

describe('finding the server', () => {
  it('uses an explicit URL and key as given, without probing', async () => {
    const { deps } = fakeDeps({}, { SYNDATIS_SERVER_URL: 'http://lan-box:4040/', SYNDATIS_API_KEY: 'k-env' });
    await expect(discoverServer({}, deps)).resolves.toEqual({ baseUrl: 'http://lan-box:4040', apiKey: 'k-env', source: 'explicit', keySource: '$SYNDATIS_API_KEY' });
    expect(deps.probe).not.toHaveBeenCalled();
    await expect(discoverServer({ url: 'http://other:1', apiKey: 'k-flag' }, deps)).resolves.toMatchObject({ baseUrl: 'http://other:1', apiKey: 'k-flag', keySource: '--api-key' });
  });

  it("trusts the tray's runtime file only once its server answers with the pid it names", async () => {
    const runtime = JSON.stringify({ url: 'http://127.0.0.1:4141', pid: 7, authToken: 'tray-token' });
    const live = fakeDeps({ files: { [paths.runtimeFile]: runtime }, servers: { 'http://127.0.0.1:4141': health({ pid: 7 }) } });
    await expect(discoverServer({}, live.deps)).resolves.toEqual({
      baseUrl: 'http://127.0.0.1:4141',
      apiKey: 'tray-token',
      source: 'runtime-file',
      keySource: "the server manager's runtime file",
    });

    // Stale: another process answers there now. Its token is not sent; the default address is next.
    const stale = fakeDeps({
      files: { [paths.runtimeFile]: runtime, [paths.envFile]: 'SYNDATIS_API_KEY="from-env-file"\n' },
      servers: { 'http://127.0.0.1:4141': health({ pid: 8 }), [DEFAULT_SERVER_URL]: health() },
    });
    await expect(discoverServer({}, stale.deps)).resolves.toEqual({
      baseUrl: DEFAULT_SERVER_URL,
      apiKey: 'from-env-file',
      source: 'default',
      keySource: 'SYNDATIS_API_KEY in ~/.synagent/.env',
    });
  });

  it('uses the token of a server this CLI started only for that same boot', async () => {
    const claim: CliServerClaim = { url: DEFAULT_SERVER_URL, pid: 100, bootId: 'boot-1', authToken: 'cli-token', owner: 'syndatis-cli' };
    const same = fakeDeps({ files: { [paths.cliClaimFile]: JSON.stringify(claim) }, servers: { [DEFAULT_SERVER_URL]: health() } });
    await expect(discoverServer({}, same.deps)).resolves.toMatchObject({ apiKey: 'cli-token', source: 'default', keySource: 'the server this CLI started' });

    const restarted = fakeDeps({ files: { [paths.cliClaimFile]: JSON.stringify(claim) }, servers: { [DEFAULT_SERVER_URL]: health({ bootId: 'boot-2' }) } });
    await expect(discoverServer({}, restarted.deps)).resolves.toMatchObject({ apiKey: '', source: 'default' });
  });

  it('follows its server through a restart that names the boot it replaced', async () => {
    const claim: CliServerClaim = { url: DEFAULT_SERVER_URL, pid: 100, bootId: 'boot-1', authToken: 'cli-token', owner: 'syndatis-cli' };
    const { deps, claims } = fakeDeps({
      files: { [paths.cliClaimFile]: JSON.stringify(claim) },
      servers: { [DEFAULT_SERVER_URL]: health({ pid: 101, bootId: 'boot-2', previousBootId: 'boot-1', startedAt: 't1' }) },
    });
    await expect(discoverServer({}, deps)).resolves.toMatchObject({ apiKey: 'cli-token', keySource: 'the server this CLI started' });
    expect(claims).toEqual([{ path: paths.cliClaimFile, claim: { ...claim, pid: 101, bootId: 'boot-2', startedAt: 't1' } }]);
  });

  it('moves the claim to the new boot after a restart, once the new boot accepts the token', async () => {
    const claim: CliServerClaim = { url: DEFAULT_SERVER_URL, pid: 100, bootId: 'boot-1', authToken: 'cli-token', owner: 'syndatis-cli' };
    const fresh = health({ pid: 101, bootId: 'boot-2', startedAt: 't1' });

    const accepted = fakeDeps({ files: { [paths.cliClaimFile]: JSON.stringify(claim) }, accepts: { [DEFAULT_SERVER_URL]: 'cli-token' } });
    await expect(followRestart(DEFAULT_SERVER_URL, 'boot-1', fresh, accepted.deps)).resolves.toBe(true);
    expect(JSON.parse(accepted.world.files[paths.cliClaimFile])).toMatchObject({ bootId: 'boot-2', pid: 101, authToken: 'cli-token' });
    // and the next command sends the token again
    accepted.world.servers[DEFAULT_SERVER_URL] = fresh;
    await expect(discoverServer({}, accepted.deps)).resolves.toMatchObject({ apiKey: 'cli-token' });

    // Refused by the new boot, or the claim is for another boot: nothing moves.
    const refused = fakeDeps({ files: { [paths.cliClaimFile]: JSON.stringify(claim) } });
    await expect(followRestart(DEFAULT_SERVER_URL, 'boot-1', fresh, refused.deps)).resolves.toBe(false);
    const other = fakeDeps({ files: { [paths.cliClaimFile]: JSON.stringify(claim) }, accepts: { [DEFAULT_SERVER_URL]: 'cli-token' } });
    await expect(followRestart(DEFAULT_SERVER_URL, 'boot-0', fresh, other.deps)).resolves.toBe(false);
    expect([...refused.claims, ...other.claims]).toHaveLength(0);
    expect(other.deps.tokenAccepted).not.toHaveBeenCalled();
  });

  it('waits for a running tray that is starting its server again, rather than starting one', async () => {
    const runtime = { url: DEFAULT_SERVER_URL, pid: 7, authToken: 'tray-token', managerPid: 50 };
    const { deps, spawned, logs } = fakeDeps({
      existing: new Set([checkout.serverEntry]),
      files: { [paths.runtimeFile]: JSON.stringify(runtime) },
      servers: { [DEFAULT_SERVER_URL]: (attempt) => (attempt < 4 ? undefined : health({ pid: 7 })) },
    });
    await expect(discoverServer({}, deps)).resolves.toMatchObject({ apiKey: 'tray-token', source: 'runtime-file' });
    expect(spawned).toHaveLength(0);
    expect(logs.join('')).toContain('is starting its server');

    // The tray is gone: its file is stale, and a server is started as usual.
    const gone = fakeDeps({
      existing: new Set([checkout.serverEntry]),
      alive: false,
      files: { [paths.runtimeFile]: JSON.stringify(runtime) },
      servers: { [DEFAULT_SERVER_URL]: (attempt) => (attempt < 3 ? undefined : health({ pid: 4242 })) },
    });
    gone.deps.isAlive = (pid) => pid === 4242;
    await discoverServer({}, gone.deps);
    expect(gone.spawned).toHaveLength(1);
  });

  it('reads SYNDATIS_API_KEY from a dotenv file', () => {
    expect(keyFromEnvFile('A=1\nexport SYNDATIS_API_KEY=\'abc\'\n')).toBe('abc');
    expect(keyFromEnvFile('SYNDATIS_API_KEY=\n')).toBeUndefined();
    expect(keyFromEnvFile(undefined)).toBeUndefined();
  });
});

describe('starting a server when none answers', () => {
  it('refuses to start one when told not to', async () => {
    const { deps, spawned } = fakeDeps();
    await expect(discoverServer({ start: false }, deps)).rejects.toThrow('starting one was turned off');
    expect(spawned).toHaveLength(0);
  });

  it('says to build when the server entry is missing, and starts nothing', async () => {
    const { deps, spawned } = fakeDeps();
    await expect(discoverServer({}, deps)).rejects.toThrow('Run `pnpm build` at the repository root');
    expect(spawned).toHaveLength(0);
  });

  it('starts node detached with a fresh token and secret, waits for health, and records the token for later commands', async () => {
    const { deps, spawned, claims, logs } = fakeDeps({
      existing: new Set([checkout.serverEntry]),
      servers: { [DEFAULT_SERVER_URL]: (attempt) => (attempt < 4 ? undefined : health({ pid: 4242, bootId: 'boot-new', startedAt: 't0' })) },
    });
    const found = await discoverServer({}, deps);

    expect(spawned).toHaveLength(1);
    const { command, args, options } = spawned[0];
    expect(command).toBe('/usr/bin/node');
    expect(args).toEqual([checkout.serverEntry]);
    expect(options.cwd).toBe(checkout.serverDir);
    expect(options.logFile).toBe(paths.logFile);
    expect(options.env).toMatchObject({ PORT: '4040', HOST: '127.0.0.1', NODE_ENV: 'production', SYNDATIS_RESTART_METHOD: 'reexec' });
    expect(options.env.SIDECAR_AUTH_TOKEN).toHaveLength(32);
    expect(options.env.SESSION_SECRET).toHaveLength(64);
    expect(options.env.SESSION_SECRET).not.toBe(options.env.SIDECAR_AUTH_TOKEN);

    expect(found).toEqual({ baseUrl: DEFAULT_SERVER_URL, apiKey: options.env.SIDECAR_AUTH_TOKEN, source: 'started-node', keySource: 'the server this CLI started' });
    expect(claims).toEqual([
      {
        path: paths.cliClaimFile,
        claim: { url: DEFAULT_SERVER_URL, pid: 4242, bootId: 'boot-new', authToken: options.env.SIDECAR_AUTH_TOKEN, startedAt: 't0', owner: 'syndatis-cli' },
      },
    ]);
    expect(logs.join('')).toContain('No Syndatis server answers at http://127.0.0.1:4040; starting one');
    expect(logs.join('')).toContain('The server is up (pid 4242).');
  });

  it('fails early, with the log tail, when the started server exits', async () => {
    const { deps } = fakeDeps({
      existing: new Set([checkout.serverEntry]),
      alive: false,
      files: { [paths.logFile]: 'starting\nError: SESSION_SECRET is required\n' },
    });
    await expect(discoverServer({}, deps)).rejects.toThrow(/exited before it answered.*SESSION_SECRET is required/s);
  });

  it('gives up after the bound', async () => {
    const { deps } = fakeDeps({ existing: new Set([checkout.serverEntry]) });
    await expect(discoverServer({ startTimeoutMs: 3_000 }, deps)).rejects.toThrow('did not answer at http://127.0.0.1:4040 within 3 s');
  });

  it('records nothing when another command\'s server won the port', async () => {
    const { deps, claims } = fakeDeps({
      existing: new Set([checkout.serverEntry]),
      servers: { [DEFAULT_SERVER_URL]: (attempt) => (attempt < 2 ? undefined : health({ pid: 999 })) },
    });
    await expect(discoverServer({}, deps)).resolves.toMatchObject({ source: 'default', apiKey: '' });
    expect(claims).toHaveLength(0);
  });

  it("takes the winning command's token once it has recorded it", async () => {
    const winner: CliServerClaim = { url: DEFAULT_SERVER_URL, pid: 999, bootId: 'boot-1', authToken: 'their-token', owner: 'syndatis-cli' };
    const { deps, world } = fakeDeps({ existing: new Set([checkout.serverEntry]) });
    let sleeps = 0;
    const sleep = deps.sleep;
    deps.sleep = async (ms) => {
      if (++sleeps === 3) world.files[paths.cliClaimFile] = JSON.stringify(winner);
      await sleep(ms);
    };
    world.servers[DEFAULT_SERVER_URL] = (attempt) => (attempt < 2 ? undefined : health({ pid: 999 }));
    await expect(discoverServer({}, deps)).resolves.toMatchObject({ source: 'default', apiKey: 'their-token' });
  });

  it('keeps waiting when the server it started lost the port to another starting server', async () => {
    const { deps } = fakeDeps({
      existing: new Set([checkout.serverEntry]),
      alive: false,
      files: { [paths.logFile]: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:4040\n' },
      servers: { [DEFAULT_SERVER_URL]: (attempt) => (attempt < 5 ? undefined : health({ pid: 999 })) },
    });
    await expect(discoverServer({}, deps)).resolves.toMatchObject({ source: 'default' });
  });

  it('starts the tray manager when it will start its server, and takes its runtime token', async () => {
    const world: Partial<World> = {
      existing: new Set([checkout.trayBinary, checkout.serverEntry]),
      files: { [paths.traySettings]: JSON.stringify({ startOnLaunch: true, port: 4040 }) },
    };
    const { deps, spawned, world: w } = fakeDeps(world, { DISPLAY: ':0' });
    w.servers[DEFAULT_SERVER_URL] = (attempt) => {
      if (attempt < 3) return undefined;
      w.files[paths.runtimeFile] = JSON.stringify({ url: DEFAULT_SERVER_URL, pid: 55, authToken: 'tray-token' });
      return health({ pid: 55 });
    };
    await expect(discoverServer({}, deps)).resolves.toEqual({
      baseUrl: DEFAULT_SERVER_URL,
      apiKey: 'tray-token',
      source: 'started-tray',
      keySource: "the server manager's runtime file",
    });
    expect(spawned.map((s) => s.command)).toEqual([checkout.trayBinary]);
  });

  it('starts node instead when the tray would not start a server, saying why', async () => {
    const cases: Array<{ world: Partial<World>; env: NodeJS.ProcessEnv; why: string }> = [
      { world: { files: { [paths.traySettings]: '{"startOnLaunch": false}' } }, env: { DISPLAY: ':0' }, why: 'startOnLaunch is off' },
      { world: { files: { [paths.traySettings]: '{"startOnLaunch": true}' } }, env: {}, why: 'no display' },
      { world: { files: { [paths.traySettings]: '{"startOnLaunch": true}' }, running: new Set(['syndatis-server-manager']) }, env: { WAYLAND_DISPLAY: 'w' }, why: 'running with its server stopped' },
    ];
    for (const { world, env, why } of cases) {
      const { deps, spawned, logs } = fakeDeps(
        { ...world, existing: new Set([checkout.trayBinary, checkout.serverEntry]), servers: { [DEFAULT_SERVER_URL]: (a) => (a < 2 ? undefined : health({ pid: 4242 })) } },
        env,
      );
      await discoverServer({}, deps);
      expect(spawned.map((s) => s.command)).toEqual(['/usr/bin/node']);
      expect(logs.join('')).toContain(why);
    }
  });
});

describe('ServerClient with a server to find', () => {
  it('finds the server once, on the first request, and tries again after a failure', async () => {
    const locate = vi
      .fn<() => Promise<{ baseUrl: string; apiKey: string }>>()
      .mockRejectedValueOnce(new Error('no server'))
      .mockResolvedValue({ baseUrl: 'http://found.test/', apiKey: 'tok' });
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      const body = String(input).endsWith('/api/sessions') ? { sessionCookie: 'sid=1' } : { personas: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const client = new ServerClient(locate);
    await expect(client.listPersonas()).rejects.toThrow('no server');
    await client.listPersonas();
    await client.listPersonas();
    expect(locate).toHaveBeenCalledTimes(2);
    expect(urls).toEqual(['http://found.test/api/sessions', 'http://found.test/api/personas', 'http://found.test/api/personas']);
    vi.unstubAllGlobals();
  });

  it('names where a refused key came from', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Invalid API key.' }), { status: 401 })));
    const client = new ServerClient(async () => ({ baseUrl: 'http://found.test', apiKey: 'old', keySource: 'SYNDATIS_API_KEY in ~/.synagent/.env' }));
    await expect(client.listPersonas()).rejects.toThrow('login failed: Invalid API key. (the key from SYNDATIS_API_KEY in ~/.synagent/.env)');
    vi.unstubAllGlobals();
  });

  it('says plainly when there is no key to log in with', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = new ServerClient(async () => ({ baseUrl: 'http://found.test', apiKey: '' }));
    await expect(client.listPersonas()).rejects.toThrow('no API key for the server at http://found.test');
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
