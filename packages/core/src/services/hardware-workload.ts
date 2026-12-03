import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { HardwareReleaseGuard, HardwareReleaseGuardFactory } from './hardware-queue.js';

const SCOPE_NAME = /^syndatis-hw-[a-f0-9]{16}-[a-zA-Z0-9_-]+\.scope$/;

function serverCgroup(): string | undefined {
  if (process.platform !== 'linux' || !process.getuid) return undefined;
  const group = readFileSync('/proc/self/cgroup', 'utf8').trim().split('\n').find((line) => line.startsWith('0::'))?.slice(3);
  return group && basename(group).endsWith('.service') && group.startsWith(`/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/`) ? group : undefined;
}

function scopeProperties(unit: string): Map<string, string> {
  const properties = execFileSync('systemctl', ['--user', 'show', unit, '--property=ControlGroup,BindsTo,After,ActiveState'], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024,
  });
  return new Map(properties.trim().split('\n').map((line) => {
    const equal = line.indexOf('=');
    return [line.slice(0, equal), line.slice(equal + 1)];
  }));
}

function pinScope(path: string, unit: string, stopAllowed: boolean): HardwareReleaseGuard {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let expected;
  try { expected = fstatSync(fd, { bigint: true }); } catch (error) { closeSync(fd); throw error; }
  return {
    identity: `${unit}:${expected.dev}:${expected.ino}`,
    canRelease() {
      if (readlinkSync(`/proc/self/fd/${fd}`).endsWith(' (deleted)')) return true;
      const events = readFileSync(`/proc/self/fd/${fd}/cgroup.events`, 'utf8');
      if (!/^populated [01]$/m.test(events)) throw new Error('Cannot read workload cgroup population.');
      return /^populated 0$/m.test(events);
    },
    requestStop() {
      if (!stopAllowed) return;
      const current = statSync(path, { bigint: true });
      if (current.dev !== expected.dev || current.ino !== expected.ino) return;
      execFile('systemctl', ['--user', 'stop', unit], { timeout: 120_000 }, () => {});
    },
    dispose() { closeSync(fd); },
  };
}

/** Populated kernel cgroups survive a server crash even when systemd reports a failed unit. */
export function recoverHardwareScopes(): HardwareReleaseGuard[] {
  if (process.platform !== 'linux' || !process.getuid) return [];
  const root = `/sys/fs/cgroup/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service`;
  const pending = [root];
  const guards: HardwareReleaseGuard[] = [];
  try {
    while (pending.length) {
      const parent = pending.pop()!;
      let entries;
      try { entries = readdirSync(parent, { withFileTypes: true }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const unit = entry.name;
        const path = join(parent, unit);
        if (!SCOPE_NAME.test(unit)) { pending.push(path); continue; }
        let guard: HardwareReleaseGuard;
        try { guard = pinScope(path, unit, false); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        guards.push(guard);
      }
    }
    return guards;
  } catch (error) {
    for (const guard of guards) guard.dispose();
    throw error;
  }
}

export function hardwareScopePrefix(sessionId: string): string {
  return `syndatis-hw-${createHash('sha256').update(sessionId).digest('hex').slice(0, 16)}-`;
}

/** Pin a session-owned scope before a queue grant can reach its caller. */
export function hardwareScopeGuard(sessionId: string, unit: string): HardwareReleaseGuardFactory {
  if (process.platform !== 'linux' || !process.getuid) throw new Error('Workload scopes require Linux and a systemd user service.');
  const prefix = hardwareScopePrefix(sessionId);
  if (!unit.startsWith(prefix) || !SCOPE_NAME.test(unit) || unit.length > 200) {
    throw new Error(`Workload scope must be named ${prefix}<unique-name>.scope.`);
  }
  const serverGroup = serverCgroup();
  if (!serverGroup) throw new Error('Workload scopes require a server running as a systemd user service.');
  const service = basename(serverGroup);
  const props = scopeProperties(unit);
  const group = join(dirname(serverGroup), unit);
  if (props.get('ControlGroup') !== group || props.get('ActiveState') !== 'active'
    || !props.get('BindsTo')?.split(' ').includes(service) || !props.get('After')?.split(' ').includes(service)
    || !group.startsWith(`/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/`)) {
    throw new Error('Workload scope must be active beside the server, with BindsTo and After set to its service.');
  }
  const path = join('/sys/fs/cgroup', group);
  const expected = statSync(path, { bigint: true });
  const identity = `${unit}:${expected.dev}:${expected.ino}`;
  return {
    identity,
    create() {
      const guard = pinScope(path, unit, true);
      try {
        if (guard.identity !== identity) throw new Error('Workload scope changed while waiting for hardware.');
        if (guard.canRelease()) throw new Error('Workload scope must contain its paused launcher before acquiring hardware.');
      } catch (error) {
        guard.dispose();
        throw error;
      }
      return guard;
    },
  };
}
