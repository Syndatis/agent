import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { basename } from 'node:path';

export function serverCgroup(): string | undefined {
  if (process.platform !== 'linux' || !process.getuid) return undefined;
  const group = readFileSync('/proc/self/cgroup', 'utf8').trim().split('\n').find((line) => line.startsWith('0::'))?.slice(3);
  return group && basename(group).endsWith('.service') && group.startsWith(`/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/`) ? group : undefined;
}

const runner = '/usr/bin/systemd-run';
const MiB = 1024 * 1024;
let scopeArgs: string[] | undefined;

/** Called once by the server. A tool's environment overrides cannot change the limit. */
export function configureCommandScope(limit = process.env.SYNDATIS_SHELL_MEMORY_MIB): void {
  scopeArgs = undefined;
  if (limit === '0') return;
  const memory = limit === undefined ? Math.min(8192, Math.floor(totalmem() / (4 * MiB))) : Number(limit);
  if (!Number.isSafeInteger(memory) || memory <= 0) throw new Error('SYNDATIS_SHELL_MEMORY_MIB must be a non-negative integer.');
  try {
    const group = serverCgroup();
    if (!group) return;
    // A scope keeps our cwd, pipes and process group. Only the shell should
    // expand variables, and command text must stay out of the unit description.
    const args = [
      '--user', '--scope', '--quiet', '--collect', '--expand-environment=no', '--description=Syndatis command',
      '--property=PartOf=' + basename(group), '--property=OOMPolicy=kill',
      '--property=MemoryMax=' + memory + 'M', '--property=MemorySwapMax=0', '--',
    ];
    // Some user managers accept MemoryMax without a delegated memory controller.
    const probe = spawnSync(runner, [...args, '/bin/sh', '-c',
      'read -r group < /proc/self/cgroup && cat "/sys/fs/cgroup${group#0::}/memory.max"'],
    { timeout: 3000, encoding: 'utf8' });
    if (probe.status !== 0 || Number(probe.stdout) !== memory * MiB) {
      throw probe.error ?? new Error(probe.stderr?.trim() || 'Could not verify memory.max');
    }
    scopeArgs = args;
  } catch (error) {
    console.warn('[shell] Command memory limits unavailable:', error);
  }
}

export function scopedCommand(file: string, args: string[]): [string, string[]] {
  return scopeArgs ? [runner, [...scopeArgs, file, ...args]] : [file, args];
}
