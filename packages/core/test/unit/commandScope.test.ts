import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { configureCommandScope, scopedCommand } from '../../src/lib/command-scope.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
vi.mock('node:fs', () => ({ readFileSync: vi.fn() }));

describe.runIf(process.platform === 'linux')('agent command memory limits', () => {
  const uid = process.getuid?.();
  const group = `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/agent.service\n`;
  const command = ['-c', 'echo "$1"', 'sh', '$HOME'];

  afterEach(() => {
    configureCommandScope('0');
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  test('uses the verified scope for the whole command without expanding its arguments', () => {
    vi.mocked(readFileSync).mockReturnValue(group);
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from('67108864\n') } as ReturnType<typeof spawnSync>);
    configureCommandScope('64');
    const [file, args] = scopedCommand('/bin/sh', command);
    expect(file).toBe('/usr/bin/systemd-run');
    expect(args).toEqual(expect.arrayContaining([
      '--user', '--scope', '--expand-environment=no', '--property=PartOf=agent.service',
      '--property=MemoryMax=64M', '--property=MemorySwapMax=0', '--property=OOMPolicy=kill',
    ]));
    expect(args.slice(-6)).toEqual(['--', '/bin/sh', ...command]);
    configureCommandScope('0');
    expect(scopedCommand('/bin/sh', command)).toEqual(['/bin/sh', command]);
  });

  test('warns when the user manager accepts the property but the kernel did not enforce it', () => {
    vi.mocked(readFileSync).mockReturnValue(group);
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from('max\n') } as ReturnType<typeof spawnSync>);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    configureCommandScope('64');
    expect(warn).toHaveBeenCalledOnce();
    expect(scopedCommand('/bin/sh', command)).toEqual(['/bin/sh', command]);
  });

  test('leaves commands outside user services alone', () => {
    vi.mocked(readFileSync).mockReturnValue('0::/system.slice/other.service');
    configureCommandScope('64');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(scopedCommand('/bin/sh', command)).toEqual(['/bin/sh', command]);
  });
});
