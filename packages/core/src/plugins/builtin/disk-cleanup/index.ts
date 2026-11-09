import type { Tool } from '../../../classes/LLMExecutor.js';
import {
  measureDisks,
  reclaimContext,
  reclaimPath,
  surveyReclaimable,
} from '../../../services/disk-space.js';
import type { NativePlugin } from '../../types.js';

/** Abilities a workflow state declares to get the tools. */
export const DISK_SURVEY_ABILITY = 'disk:survey';
export const DISK_RECLAIM_ABILITY = 'disk:reclaim';

export const DISK_STATUS_TOOL_NAME = 'disk_status';
export const DISK_SURVEY_TOOL_NAME = 'disk_survey';
export const DISK_RECLAIM_TOOL_NAME = 'disk_reclaim';

const gigabytes = (bytes: number) => Math.round((bytes / 1e9) * 10) / 10;

function createDiskTools(): Tool[] {
  const status: Tool = {
    name: DISK_STATUS_TOOL_NAME,
    description:
      'The disks the harness stores data on: for each, its mount, the watched paths on it, size, free space ' +
      'and whether it is below the low-space threshold. Also the cleanup settings: which kinds may be removed ' +
      'and how old something must be.',
    parameters: [],
    executor: async () => {
      const ctx = await reclaimContext();
      const disks = await measureDisks(ctx.roots);
      return JSON.stringify({
        ok: true,
        thresholdPercent: ctx.config.thresholdPercent,
        kinds: ctx.config.kinds,
        minAgeMinutes: ctx.config.minAgeMinutes,
        disks: disks.map((disk) => ({
          device: disk.device,
          mount: disk.mount,
          paths: disk.paths,
          totalGB: gigabytes(disk.totalBytes),
          freeGB: gigabytes(disk.freeBytes),
          freePercent: Math.round(disk.freePercent * 10) / 10,
          low: disk.freePercent < ctx.config.thresholdPercent,
        })),
      });
    },
  };

  const survey: Tool = {
    name: DISK_SURVEY_TOOL_NAME,
    description:
      'List what could be removed to free space, largest first: build trees (gitignored build/dist/target ' +
      'folders in checkouts), scratch and spilled logs, and agent artifacts in working directories. Only ' +
      'what `disk_reclaim` would accept is listed. `eligible: false` means something in it is too recent. ' +
      'A folder\'s size includes its listed children. `prune: true` marks a scratch, logs or artifacts ' +
      'folder itself: reclaiming it removes only its old entries. Walking large folders takes a while.',
    parameters: [
      { name: 'device', type: 'string', description: 'Only this disk (the `device` from disk_status). Default: every watched disk.', required: false },
      { name: 'limit', type: 'number', description: 'At most this many entries (default 80).', required: false },
    ],
    executor: async (args: Record<string, unknown>) => {
      const ctx = await reclaimContext();
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 500) : undefined;
      const device = typeof args.device === 'string' && args.device.trim() ? args.device.trim() : undefined;
      const candidates = await surveyReclaimable(ctx, { device, limit });
      return JSON.stringify({
        ok: true,
        minAgeMinutes: ctx.config.minAgeMinutes,
        candidates: candidates.map((c) => ({ ...c, gigabytes: gigabytes(c.bytes) })),
      });
    },
  };

  const reclaim: Tool = {
    name: DISK_RECLAIM_TOOL_NAME,
    description:
      'Remove one recoverable folder or file to free disk space, and log it with your reason. It refuses ' +
      'anything outside the watched storage paths, anything that is not a build tree, scratch, a spilled log ' +
      'or an agent artifact in a working directory, anything git tracks, the harness\'s own checkout, and ' +
      'anything modified recently (a session may be using it). A scratch, logs or artifacts folder itself is ' +
      'pruned: only its old entries go. Removal cannot be undone.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute path, as `disk_survey` lists it.', required: true },
      { name: 'reason', type: 'string', description: 'Why it is recoverable and safe to remove, for the log.', required: true },
    ],
    executor: async (args: Record<string, unknown>) => {
      const target = typeof args.path === 'string' ? args.path.trim() : '';
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (!target) return JSON.stringify({ ok: false, error: '`path` is required.' });
      if (!reason) return JSON.stringify({ ok: false, error: '`reason` is required: say why it is recoverable.' });
      const result = await reclaimPath(target, reason, await reclaimContext());
      return JSON.stringify(result.ok ? { ...result, freedGB: gigabytes(result.freedBytes) } : result);
    },
  };

  return [status, survey, reclaim];
}

export function createDiskCleanupPlugin(): NativePlugin {
  return {
    name: 'disk-cleanup',
    version: '0.1.0',
    description:
      'Free disk space by removing recoverable data the harness left: build trees, scratch, spilled logs and ' +
      'agent artifacts in working directories. Tools: disk_status, disk_survey, disk_reclaim.',
    abilities: {
      [DISK_SURVEY_ABILITY]: [DISK_STATUS_TOOL_NAME, DISK_SURVEY_TOOL_NAME],
      [DISK_RECLAIM_ABILITY]: [DISK_STATUS_TOOL_NAME, DISK_SURVEY_TOOL_NAME, DISK_RECLAIM_TOOL_NAME],
    },
    tools: createDiskTools(),
  };
}
