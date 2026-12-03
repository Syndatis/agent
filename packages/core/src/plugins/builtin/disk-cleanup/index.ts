import type { Tool } from '../../../classes/LLMExecutor.js';
import {
  BUILD_TREE_MIN_AGE_MINUTES,
  inspectDiskPath,
  KEEP_MARKER,
  measureDisks,
  reclaimContext,
  reclaimPath,
  surveyReclaimable,
} from '../../../services/disk-space.js';
import type { NativePlugin } from '../../types.js';

/** Abilities a workflow state declares to get the tools. */
const DISK_SURVEY_ABILITY = 'disk:survey';
const DISK_RECLAIM_ABILITY = 'disk:reclaim';

const DISK_STATUS_TOOL_NAME = 'disk_status';
const DISK_SURVEY_TOOL_NAME = 'disk_survey';
const DISK_RECLAIM_TOOL_NAME = 'disk_reclaim';
const DISK_INSPECT_TOOL_NAME = 'disk_inspect';

const gigabytes = (bytes: number) => Math.round((bytes / 1e9) * 10) / 10;

function createDiskTools(): Tool[] {
  const status: Tool = {
    name: DISK_STATUS_TOOL_NAME,
    readOnly: true,
    description:
      'The disks the harness stores data on: for each, its mount, the watched paths on it, size, free space ' +
      'and whether it is below the low-space threshold. Also the cleanup settings: which kinds may be removed ' +
      'and how long something must have been left alone.',
    parameters: [],
    executor: async () => {
      const ctx = await reclaimContext();
      const disks = await measureDisks(ctx.roots);
      return JSON.stringify({
        ok: true,
        thresholdPercent: ctx.config.thresholdPercent,
        kinds: ctx.config.kinds,
        minAgeMinutes: ctx.config.minAgeMinutes,
        buildTreeMinAgeMinutes: Math.max(ctx.config.minAgeMinutes, BUILD_TREE_MIN_AGE_MINUTES),
        keepFile: KEEP_MARKER,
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
    readOnly: true,
    description:
      'List what could be removed to free space, largest first: build trees (gitignored build/dist/target ' +
      'folders in checkouts) and scratch and spilled logs. Only what the deletion policy accepts is listed. ' +
      '`eligible: false` means something is too recent or could not be fully checked. ' +
      'A folder\'s size includes its listed children. `prune: true` marks a scratch or logs ' +
      'folder itself: reclaiming it removes only its old entries. `protected` names the largest folders the cleanup ' +
      'may never touch (`why: artifacts`: where sessions keep their results; `why: keep-file`: protected by a ' +
      `${KEEP_MARKER} file): they are for the user to go through, so report them, never try to remove them. ` +
      '`skipped` names paths that could not be ' +
      'read, with the operation and errno; `skippedTotal` counts them before the 40-entry cap. ' +
      '`blocked: true` means repeated access failures: report it for the user to fix; do not retry. Walking large folders takes a while.',
    parameters: [
      { name: 'device', type: 'string', description: 'Only this disk (the `device` from disk_status). Default: every watched disk.', required: false },
      { name: 'limit', type: 'number', description: 'At most this many ordinary entries (default 80); blocked candidates are also retained for reporting.', required: false },
    ],
    executor: async (args: Record<string, unknown>) => {
      const ctx = await reclaimContext();
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 500) : undefined;
      const device = typeof args.device === 'string' && args.device.trim() ? args.device.trim() : undefined;
      const { candidates, protectedFolders, skipped, skippedTotal } = await surveyReclaimable(ctx, { device, limit });
      return JSON.stringify({
        ok: true,
        minAgeMinutes: ctx.config.minAgeMinutes,
        buildTreeMinAgeMinutes: Math.max(ctx.config.minAgeMinutes, BUILD_TREE_MIN_AGE_MINUTES),
        candidates: candidates.map((c) => ({ ...c, gigabytes: gigabytes(c.bytes) })),
        protected: protectedFolders.map((f) => ({ ...f, gigabytes: gigabytes(f.bytes) })),
        skipped,
        skippedTotal,
      });
    },
  };

  const inspect: Tool = {
    name: DISK_INSPECT_TOOL_NAME,
    readOnly: true,
    description:
      'Look inside a candidate folder anywhere under the watched storage roots. Read-only metadata: ' +
      'name, path, type, allocated bytes of the entry itself and its modification time (`newest`). ' +
      'Inspects at most `limit` entries per directory, sorts those largest first, and descends only into ' +
      'listed directories, to `depth` levels. `limited: true` means a listing was cut; inspect a subfolder ' +
      'or raise the limit to see more. Directory bytes are not subtree totals. ' +
      'A listing can be partial: unreadable children keep their metadata with `unreadable: true` and ' +
      'an errno `code` (for example EACCES), and have no `entries`. Judge the readable rest of the folder. ' +
      'Skips .git and never follows symbolic links (listed as symlink); refuses a link as the requested path ' +
      'or in its ancestors, paths outside the roots and an unreadable requested folder or ancestor. Does not read file contents.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute path of the folder to inspect.', required: true },
      { name: 'depth', type: 'integer', description: 'Directory levels to list (default 1, max 3).', minimum: 1, maximum: 3, default: 1, required: false },
      { name: 'limit', type: 'integer', description: 'Entries per directory (default 50, max 500).', minimum: 1, maximum: 500, default: 50, required: false },
    ],
    executor: async (args: Record<string, unknown>) => {
      const target = typeof args.path === 'string' ? args.path.trim() : '';
      if (!target) return JSON.stringify({ ok: false, error: '`path` is required.' });
      if (args.depth !== undefined && typeof args.depth !== 'number') return JSON.stringify({ ok: false, error: '`depth` must be a whole number from 1 to 3.' });
      if (args.limit !== undefined && typeof args.limit !== 'number') return JSON.stringify({ ok: false, error: '`limit` must be a whole number from 1 to 500.' });
      return JSON.stringify(await inspectDiskPath(target, await reclaimContext(), args.depth as number | undefined, args.limit as number | undefined));
    },
  };

  const reclaim: Tool = {
    name: DISK_RECLAIM_TOOL_NAME,
    description:
      'Remove one recoverable folder or file to free disk space, and log it with your reason. It refuses ' +
      'everything except scratch, spilled logs and idle build trees in the watched storage paths: never ' +
      '`.synagent/artifacts` (where sessions keep results and evidence), deliverables, notes, reports or ' +
      `histories, anything under or beside a ${KEEP_MARKER} file, anything git tracks, the harness's own checkout, ` +
      'and anything modified recently (a session may be using it; a build tree waits a week). A scratch or logs ' +
      'folder itself is pruned: only its old entries go. Your reason cannot widen this: a refusal is final. ' +
      'Removal cannot be undone.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute path, as `disk_survey` lists it.', required: true },
      { name: 'reason', type: 'string', description: 'Why it is safe to remove, for the log: name the survey entry it came from.', required: true },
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

  return [status, survey, inspect, reclaim];
}

export function createDiskCleanupPlugin(): NativePlugin {
  return {
    name: 'disk-cleanup',
    version: '0.1.0',
    description:
      'Free disk space by removing what sessions are told is disposable: scratch, spilled logs and idle build trees. ' +
      'Never what they are told to keep (artifacts, deliverables, notes, reports). Tools: disk_status, disk_survey, disk_inspect, disk_reclaim.',
    abilities: {
      [DISK_SURVEY_ABILITY]: [DISK_STATUS_TOOL_NAME, DISK_SURVEY_TOOL_NAME, DISK_INSPECT_TOOL_NAME],
      [DISK_RECLAIM_ABILITY]: [DISK_STATUS_TOOL_NAME, DISK_SURVEY_TOOL_NAME, DISK_INSPECT_TOOL_NAME, DISK_RECLAIM_TOOL_NAME],
    },
    tools: createDiskTools(),
  };
}
