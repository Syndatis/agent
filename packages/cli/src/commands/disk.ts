/**
 * `disk` — the disk-space alert and its cleanup, as the desktop's Disk space
 * panel has them.
 *
 *   disk                     the disks, recent cleanups and the settings
 *   disk check               measure again now
 *   disk config [options]    change settings (only the ones given)
 *   disk cleanup [device]    start a cleanup now (of the fullest disk without a device)
 */
import type { DiskConfigPatch } from '@syndatis-agent/api-client';
import { RECLAIM_KINDS, type ReclaimKind } from '@syndatis-agent/core/services/disk-space';
import chalk from 'chalk';
import { Command } from 'commander';

import { clientFor, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { formatDisk } from '../lib/views.js';

export interface DiskConfigOptions {
  enable?: boolean;
  disable?: boolean;
  threshold?: string;
  checkMinutes?: string;
  path?: string[];
  clearPaths?: boolean;
  workingDirs?: boolean;
  kinds?: string;
  minAge?: string;
  cooldown?: string;
  connection?: string;
}

function number(raw: string, flag: string, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${flag} must be a number from ${min} to ${max}, not '${raw}'.`);
  }
  return value;
}

/** The settings change the flags ask for; only what was given is sent. */
export function buildDiskPatch(options: DiskConfigOptions): DiskConfigPatch {
  const patch: DiskConfigPatch = {};
  if (options.enable && options.disable) throw new Error('--enable and --disable cannot go together.');
  if (options.enable) patch.enabled = true;
  if (options.disable) patch.enabled = false;
  if (options.threshold !== undefined) patch.thresholdPercent = number(options.threshold, '--threshold', 0.1, 99);
  if (options.checkMinutes !== undefined) patch.checkMinutes = number(options.checkMinutes, '--check-minutes', 1, 1440);
  if (options.path?.length && options.clearPaths) throw new Error('--path and --clear-paths cannot go together.');
  if (options.path?.length) patch.paths = options.path;
  if (options.clearPaths) patch.paths = [];
  if (options.workingDirs !== undefined) patch.workingDirectories = options.workingDirs;
  if (options.kinds !== undefined) {
    const kinds = options.kinds.split(',').map((k) => k.trim()).filter(Boolean);
    const wrong = kinds.filter((k) => !RECLAIM_KINDS.includes(k as ReclaimKind));
    if (wrong.length) throw new Error(`unknown kind(s) ${wrong.join(', ')}; the kinds are ${RECLAIM_KINDS.join(', ')}.`);
    patch.kinds = kinds as ReclaimKind[];
  }
  if (options.minAge !== undefined) patch.minAgeMinutes = number(options.minAge, '--min-age', 0, 100_000);
  if (options.cooldown !== undefined) patch.cooldownMinutes = number(options.cooldown, '--cooldown', 0, 100_000);
  if (options.connection !== undefined) patch.connectionId = options.connection === 'default' ? null : options.connection;
  return patch;
}

export function createDiskCommand(): Command {
  const command = withServerOptions(
    new Command('disk')
      .description('Disk space: the disks watched, recent cleanups and the settings')
      .option('--json', 'print the answer as JSON'),
  ).action(async (options: ServerOptions & { json?: boolean }) => {
    await runAction(async () => {
      const status = await clientFor(options).getDiskStatus();
      print(options.json ? `${JSON.stringify(status, null, 2)}\n` : formatDisk(status));
    });
  });

  command.addCommand(
    withServerOptions(new Command('check').description('Measure the disks again now')).action(async (options: ServerOptions) => {
      await runAction(async () => print(formatDisk(await clientFor(options).checkDisk())));
    }),
  );

  command.addCommand(
    withServerOptions(
      new Command('config')
        .description('Change the disk settings (only the ones given), then measure again')
        .option('--enable', 'watch the disks')
        .option('--disable', 'stop watching')
        .option('--threshold <percent>', 'a disk with less free than this is low')
        .option('--check-minutes <n>', 'how often to measure')
        .option('--path <dir...>', 'extra paths to watch (replaces the list)')
        .option('--clear-paths', 'watch no extra paths')
        .option('--working-dirs', 'watch the directories sessions work in')
        .option('--no-working-dirs', 'do not watch them')
        .option('--kinds <list>', `what a cleanup may remove, comma-separated: ${RECLAIM_KINDS.join(', ')}`)
        .option('--min-age <minutes>', 'leave anything changed more recently than this')
        .option('--cooldown <minutes>', 'wait this long after a cleanup before an automatic one on the same disk')
        .option('--connection <id>', 'connection the cleanup runs on ("default" for the default)'),
    ).action(async (options: ServerOptions & DiskConfigOptions) => {
      await runAction(async () => {
        const patch = buildDiskPatch(options);
        if (Object.keys(patch).length === 0) throw new Error('nothing to change; see "disk config --help".');
        print(formatDisk(await clientFor(options).saveDiskSettings(patch)));
      });
    }),
  );

  command.addCommand(
    withServerOptions(
      new Command('cleanup')
        .description('Start a disk cleanup now: the disk-cleanup workflow, filed under General')
        .argument('[device]', 'device id from "disk" (default: the fullest disk)'),
    ).action(async (device: string | undefined, options: ServerOptions) => {
      await runAction(async () => {
        const run = await clientFor(options).startDiskCleanup(device);
        print(chalk.green(`Cleanup started on ${run.mount}${run.sessionId ? ` (session ${run.sessionId})` : ''}.\n`));
        if (run.sessionId) print(chalk.dim(`Watch it with: syndatis-cli session show ${run.sessionId} --follow\n`));
      });
    }),
  );

  return command;
}
