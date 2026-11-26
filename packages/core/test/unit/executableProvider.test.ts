import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExecutableProviderExecutor, shellTemplate } from '../../src/providers/ExecutableProviderExecutor.js';
import { RestApiProviderExecutor, substituteUrl } from '../../src/providers/RestApiProviderExecutor.js';
import type { ExecutableProvider, ProviderContext, RestApiProvider } from '../../src/types/provider.js';

const executor = new ExecutableProviderExecutor();
const run = (provider: Partial<ExecutableProvider>, params: Record<string, unknown> = {}, extra: Partial<ProviderContext> = {}) =>
  executor.execute({ type: 'executable', command: 'true', ...provider } as ExecutableProvider, {
    params: new Map(Object.entries(params)),
    allowTrusted: false,
    ...extra,
  } as ProviderContext);

describe.skipIf(process.platform === 'win32')('executable providers', () => {
  it('never lets a value reach a shell as code', async () => {
    const value = 'a.ts; echo INJECTED $(echo SUBST)';
    const withArgs = await run({ command: 'echo', args: ['lint', '${filePath}'] }, { filePath: value });
    expect(withArgs.data).toBe(`lint ${value}`);

    const script = await run({ command: 'printf "%s|" "${filePath}" ${filePath}' }, { filePath: value });
    expect(script.stdout).not.toContain('INJECTED|SUBST');
    expect(script.stdout).toContain(`${value}|`);

    const quoted = await run({ command: "echo 'path: ${filePath}'" }, { filePath: 'a b; c' });
    expect(quoted.data).toBe('path: a b; c');

    const memory = new Map([['note', '`id`']]);
    const fromMemory = await run({ command: 'echo "$memory("note")"' }, {}, { memory: { get: (k: string) => memory.get(k), entries: () => [...memory] } as never });
    expect(fromMemory.data).toBe('`id`');
  });

  it('keeps a path with a space whole', async () => {
    const result = await run({ command: 'printf', args: ['%s|', '${file}'] }, { file: 'my file.ts' });
    expect(result.stdout).toBe('my file.ts|');
  });

  it('reports a command killed by a signal as a failure', async () => {
    const result = await run({ command: 'kill -SEGV $$' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('SIGSEGV');
  });

  it('kills the whole command at its timeout', async () => {
    const started = Date.now();
    const result = await run({ command: 'sleep 3; echo done', timeout: 300 });
    expect(result).toMatchObject({ success: false, errorCode: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('settles when an error template\'s output does not parse', async () => {
    const result = await run({ command: 'false', outputParser: 'json', errorTemplate: 'Build failed: ${exitCode}' });
    expect(result).toMatchObject({ success: true, data: 'Build failed: 1' });
  });

  it('runs a relative working directory inside the run\'s directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'exec-provider-'));
    try {
      mkdirSync(join(root, 'build'));
      const result = await run({ command: 'pwd', workingDirectory: 'build' }, {}, { workingDirectory: root });
      expect(result.data).toBe(join(root, 'build'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('turns values into shell variables, inside single quotes too', async () => {
    const { script, vars } = await shellTemplate("cd \"${dir}\" && echo '${dir}' ${missing}", { params: new Map([['dir', '/x y']]) } as ProviderContext);
    expect(script).toBe("cd \"${SYNDATIS_V0}\" && echo ''\"${SYNDATIS_V1}\"'' ${missing}");
    expect(vars).toEqual({ SYNDATIS_V0: '/x y', SYNDATIS_V1: '/x y' });
  });

  it('reads dotted values in the sandbox, and passes them as data', async () => {
    const build = { dir: 'out dir', file: 'a.ts; echo INJECTED $(echo SUBST)' };
    const withArgs = await run({ command: 'printf', args: ['%s|', '${build.file}'] }, { build });
    expect(withArgs.stdout).toBe(`${build.file}|`);

    const script = await run({ command: 'printf "%s|" "${build.file}" \'${build.dir}\'' }, { build });
    expect(script.stdout).toBe(`${build.file}|out dir|`);
    expect(script.stdout).not.toContain('INJECTED|SUBST');

    const { script: text, vars } = await shellTemplate('echo ${build.dir} ${build.nope.deeper}', { params: new Map([['build', build]]) } as ProviderContext);
    expect(text).toBe('echo ${SYNDATIS_V0} ${build.nope.deeper}');
    expect(vars).toEqual({ SYNDATIS_V0: 'out dir' });

    const templated = await run({ command: 'echo built', successTemplate: '${stdout.trim().toUpperCase()} (${exitCode})' });
    expect(templated.data).toBe('BUILT (0)');
  });
});

describe('REST providers', () => {
  const options = { trusted: false };

  it('encode substituted values in the URL, except a base that opens it', async () => {
    const values = new Map<string, unknown>([['userId', '1/../admin?x='], ['base', 'https://api.example.com/v1'], ['user', { id: 'a/b' }]]);
    expect(await substituteUrl('${base}/users/${userId}', values, options)).toBe('https://api.example.com/v1/users/1%2F..%2Fadmin%3Fx%3D');
    expect(await substituteUrl('${base}/users/${user.id}', values, options)).toBe('https://api.example.com/v1/users/a%2Fb');
  });

  it('fill dotted values into the URL, headers and body', async () => {
    const seen: { url?: string; auth?: string; body?: string } = {};
    const server = createServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        Object.assign(seen, { url: req.url, auth: req.headers.authorization, body });
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const provider: RestApiProvider = {
        type: 'rest',
        method: 'POST',
        url: `http://127.0.0.1:${port}/users/\${user.id}`,
        headers: { Authorization: 'Bearer ${auth.token}' },
        body: { name: '${user.name}', tags: ['${user.tags[0]}'] },
      };
      const user = { id: '7 8', name: 'Ada', tags: ['admin'] };
      const result = await new RestApiProviderExecutor().execute(provider, {
        params: new Map<string, unknown>([['user', user], ['auth', { token: 'secret' }]]),
        allowTrusted: false,
      });
      expect(result).toMatchObject({ success: true, data: { ok: true } });
      expect(seen).toEqual({ url: '/users/7%208', auth: 'Bearer secret', body: '{"name":"Ada","tags":["admin"]}' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
