import { beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({
  exec: vi.fn(), stop: vi.fn(), read: vi.fn(), list: vi.fn(), readlink: vi.fn(), stat: vi.fn(), fstat: vi.fn(), open: vi.fn(), close: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: io.stop, execFileSync: io.exec }));
vi.mock('node:fs', () => ({
  constants: { O_RDONLY: 0, O_DIRECTORY: 65536, O_NOFOLLOW: 131072 },
  readFileSync: io.read, readdirSync: io.list, readlinkSync: io.readlink, statSync: io.stat, fstatSync: io.fstat, openSync: io.open, closeSync: io.close,
}));

import { hardwareScopeGuard, hardwareScopePrefix, recoverHardwareScopes } from '../../src/services/hardware-workload.js';

describe.runIf(process.platform === 'linux')('hardware workload scope', () => {
  const session = 'scope-owner';
  const unit = `${hardwareScopePrefix(session)}test.scope`;
  const uid = process.getuid!();
  const parent = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
  const path = `/sys/fs/cgroup${parent}/${unit}`;
  const properties = `ControlGroup=${parent}/${unit}\nBindsTo=agent.service\nAfter=agent.service\nActiveState=active\n`;

  beforeEach(() => {
    vi.resetAllMocks();
    io.exec.mockReturnValue(properties);
    io.read.mockImplementation((file: string) => file === '/proc/self/cgroup' ? `0::${parent}/agent.service\n` : 'populated 1\nfrozen 0\n');
    io.readlink.mockReturnValue(path);
    io.stat.mockReturnValue({ dev: 10n, ino: 11n });
    io.fstat.mockReturnValue({ dev: 10n, ino: 11n });
    io.open.mockReturnValue(123);
    io.list.mockReturnValue([]);
  });

  test('pins the cgroup at grant time and releases only after empty or removed', () => {
    const factory = hardwareScopeGuard(session, unit);
    expect(io.open).not.toHaveBeenCalled();
    const guard = factory.create();
    expect(guard.identity).toBe(factory.identity);
    expect(guard.canRelease()).toBe(false);
    guard.requestStop();
    expect(io.stop).toHaveBeenCalledWith('systemctl', ['--user', 'stop', unit], { timeout: 120_000 }, expect.any(Function));
    io.read.mockReturnValue('populated 0\n');
    expect(guard.canRelease()).toBe(true);
    io.read.mockImplementation(() => { throw new Error('gone'); });
    io.readlink.mockReturnValue(`${path} (deleted)`);
    expect(guard.canRelease()).toBe(true);
    guard.dispose();
    expect(io.close).toHaveBeenCalledWith(123);
  });

  test.each(['foreign.scope', `${hardwareScopePrefix(session)}../bad.scope`, '--help', `${hardwareScopePrefix('other')}test.scope`, `${hardwareScopePrefix(session)}.scope`])('rejects invalid or foreign scope %s before I/O', (name) => {
    expect(() => hardwareScopeGuard(session, name)).toThrow(/must be named/);
    expect(io.exec).not.toHaveBeenCalled();
  });

  test.each(['a', '0', '_', '-', 'work_123-test'])('startup recovers accepted scope suffix %s', (suffix) => {
    const name = `${hardwareScopePrefix(session)}${suffix}.scope`;
    io.exec.mockReturnValue(properties.replaceAll(unit, name));
    const guard = hardwareScopeGuard(session, name).create();
    guard.dispose();
    io.list.mockReturnValue([{ name, isDirectory: () => true }]);
    const recovered = recoverHardwareScopes();
    expect(recovered).toHaveLength(1);
    expect(recovered[0].identity).toBe(guard.identity);
    recovered[0].dispose();
  });

  test.each([
    properties.replace('BindsTo=agent.service', 'BindsTo='),
    properties.replace('After=agent.service', 'After='),
    properties.replace('ActiveState=active', 'ActiveState=inactive'),
    properties.replace(`ControlGroup=${parent}`, 'ControlGroup=/elsewhere'),
  ])('rejects a scope without the required server lifetime binding', (props) => {
    io.exec.mockReturnValue(props);
    expect(() => hardwareScopeGuard(session, unit)).toThrow(/active beside the server/);
    expect(io.open).not.toHaveBeenCalled();
  });

  test('rejects replaced or empty scopes at grant time and closes the descriptor', () => {
    const factory = hardwareScopeGuard(session, unit);
    io.fstat.mockReturnValue({ dev: 10n, ino: 12n });
    expect(() => factory.create()).toThrow(/changed/);
    expect(io.close).toHaveBeenCalledTimes(1);
    io.fstat.mockReturnValue({ dev: 10n, ino: 11n });
    io.read.mockReturnValue('populated 0\n');
    expect(() => factory.create()).toThrow(/paused launcher/);
    expect(io.close).toHaveBeenCalledTimes(2);
  });

  test('does not stop a replacement scope and does not infer termination from a read failure', () => {
    const guard = hardwareScopeGuard(session, unit).create();
    io.stat.mockReturnValue({ dev: 10n, ino: 12n });
    guard.requestStop();
    expect(io.stop).not.toHaveBeenCalled();
    io.read.mockImplementation(() => { throw new Error('unreadable'); });
    expect(() => guard.canRelease()).toThrow('unreadable');
    guard.dispose();
  });

  test.each(['active', 'failed'])('recovers populated %s scopes from the kernel tree', (state) => {
    const root = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`;
    io.list.mockImplementation((dir: string) => dir === root ? [{ name: 'app.slice', isDirectory: () => true }] : [{ name: unit, isDirectory: () => true }]);
    io.exec.mockReturnValue(properties.replace('ActiveState=active', `ActiveState=${state}`));
    const guards = recoverHardwareScopes();
    expect(guards).toHaveLength(1);
    expect(guards[0].canRelease()).toBe(false);
    guards[0].requestStop();
    expect(io.stop).not.toHaveBeenCalled();
    guards[0].dispose();
  });

  test('recovers outside a systemd server without stopping another service scope', () => {
    io.read.mockImplementation((file: string) => file === '/proc/self/cgroup' ? '0::/terminal.scope\n' : 'populated 1\n');
    io.list.mockReturnValue([{ name: unit, isDirectory: () => true }]);
    const [guard] = recoverHardwareScopes();
    expect(guard.canRelease()).toBe(false);
    guard.requestStop();
    expect(io.stop).not.toHaveBeenCalled();
    guard.dispose();
  });

  test('scan errors fail startup closed and pin errors close descriptors', () => {
    io.list.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    expect(() => recoverHardwareScopes()).toThrow('denied');
    io.list.mockReturnValue([{ name: unit, isDirectory: () => true }]);
    io.fstat.mockImplementation(() => { throw new Error('stat failed'); });
    expect(() => recoverHardwareScopes()).toThrow('stat failed');
    expect(io.close).toHaveBeenCalledWith(123);
  });
});
