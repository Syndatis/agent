import type { Tool } from '../../../classes/LLMExecutor.js';
import { describeJobTrigger, getJobsProvider, type Job, type JobInput, type JobsProvider } from '../../../services/jobs.js';
import type { NativePlugin } from '../../types.js';
import { flag, str } from '../tool-args.js';
import { compactFailure, compactSuccess } from '../tool-response.js';

export const JOB_CREATE_TOOL_NAME = 'job_create';
export const JOB_LIST_TOOL_NAME = 'job_list';
export const JOB_UPDATE_TOOL_NAME = 'job_update';

const UNAVAILABLE = 'Scheduled jobs are not available here: they need the Syndatis server.';

const number = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** A job as the tools answer it. */
function brief(job: Job): Record<string, unknown> {
  return {
    id: job.id, name: job.name, status: job.status, ...(job.statusNote ? { statusNote: job.statusNote } : {}),
    trigger: describeJobTrigger(job.trigger), repeat: job.repeat,
    does: job.action.kind === 'message' ? `writes to session ${job.action.sessionId}` : 'starts a new chat',
    ...(job.nextAt ? { [job.trigger.kind === 'hook' ? 'nextCheck' : 'nextRun']: job.nextAt } : {}),
    fired: job.fireCount, ...(job.lastCheck ? { lastCheck: job.lastCheck } : {}), ...(job.runs[0] ? { lastRun: job.runs[0] } : {}),
  };
}

/** The flat arguments as the scheduler's input; throws on a mix that names no trigger or two. */
export function jobInputOf(args: Record<string, unknown>, now = Date.now()): JobInput {
  const inMinutes = number(args.in_minutes);
  const given = [
    str(args.at) !== undefined && 'at', inMinutes !== undefined && 'in_minutes', number(args.every_minutes) !== undefined && 'every_minutes',
    str(args.cron) !== undefined && 'cron',
  ].filter(Boolean);
  const command = str(args.check_command);
  if (command) {
    if (given.some((g) => g !== 'every_minutes')) throw new Error('A hook (check_command) is checked every `every_minutes`; leave out at, in_minutes and cron.');
  } else if (given.length !== 1) {
    throw new Error('Give exactly one of at, in_minutes, every_minutes or cron; or check_command with every_minutes for a hook.');
  }
  const trigger: JobInput['trigger'] = command
    ? {
      kind: 'hook', minutes: number(args.every_minutes) ?? 5, command, when: str(args.fire_when) ?? 'success',
      ...(str(args.check_cwd) ? { cwd: str(args.check_cwd) } : {}),
      ...(number(args.check_timeout_seconds) !== undefined ? { timeoutSeconds: number(args.check_timeout_seconds) } : {}),
    }
    : str(args.cron) ? { kind: 'cron', schedule: str(args.cron) }
      : number(args.every_minutes) !== undefined ? { kind: 'every', minutes: number(args.every_minutes) }
        : { kind: 'at', at: inMinutes !== undefined ? new Date(now + inMinutes * 60_000).toISOString() : str(args.at) };
  const prompt = str(args.prompt) ?? '';
  const does = str(args.action) ?? 'message';
  return {
    name: str(args.name) ?? '',
    trigger,
    action: does === 'chat'
      ? { kind: 'chat', prompt, ...(str(args.connection_id) ? { connectionId: str(args.connection_id) } : {}), ...(str(args.directory) ? { projectDirectory: str(args.directory) } : {}) }
      : { kind: does, prompt, ...(str(args.session_id) ? { sessionId: str(args.session_id) } : {}) },
    ...(flag(args.repeat) !== undefined ? { repeat: flag(args.repeat) } : {}),
    ...(number(args.max_runs) !== undefined ? { maxRuns: number(args.max_runs) } : {}),
    ...(str(args.project_id) ? { projectId: str(args.project_id) } : {}),
    ...(str(args.task_id) ? { taskId: str(args.task_id) } : {}),
  };
}

async function answer(run: (jobs: JobsProvider) => Promise<Record<string, unknown>>): Promise<string> {
  const jobs = getJobsProvider();
  if (!jobs) return compactFailure(UNAVAILABLE);
  try {
    return compactSuccess(await run(jobs));
  } catch (err) {
    return compactFailure(err instanceof Error ? err.message : String(err));
  }
}

/** The job tools; `write: false` leaves only the list. */
export function createJobsTools({ write = true }: { write?: boolean } = {}): Tool[] {
  const list: Tool = {
    name: JOB_LIST_TOOL_NAME,
    description: 'List the scheduled jobs of this project (every project\'s from General): what sets each one off, what it does, when it is next due, and how its last check and run went.',
    readOnly: true,
    parameters: [{ name: 'include_finished', type: 'boolean', description: 'Include jobs that are done (default false).', required: false }],
    executor: (args) => answer(async (jobs) => {
      const all = (await jobs.list()).filter((job) => flag(args.include_finished) || job.status !== 'finished');
      return { count: all.length, now: new Date().toISOString(), jobs: all.map(brief) };
    }),
  };
  if (!write) return [list];
  return [{
    name: JOB_CREATE_TOOL_NAME,
    description:
      'Schedule something for later: a timer, or a hook that checks a condition. When the job fires, `prompt` is sent to a session '
      + '(this one unless session_id names another; it starts a turn if the session is at rest) or starts a new chat (action "chat"). '
      + 'Timer: at, in_minutes, every_minutes or cron. Hook: check_command, a shell command the server runs every every_minutes '
      + '(5 by default) without a model; the job fires when it succeeds, fails or answers something new (fire_when), with its output attached. '
      + 'A hook fires once and is done, unless repeat is true: then it fires again each time the condition becomes true after having been false. '
      + 'Use it instead of sleeping or polling inside a turn: end your turn, and the job wakes you. Jobs survive a server restart.',
    readOnly: false,
    parameters: [
      { name: 'name', type: 'string', description: 'What the job is for, in a few words.', required: true },
      { name: 'prompt', type: 'string', description: 'What the session is told when the job fires. Write it to be understood on its own, later.', required: true },
      { name: 'at', type: 'string', description: 'Fire once at this time: ISO 8601, with an offset or Z (without one, the server\'s local time).', required: false },
      { name: 'in_minutes', type: 'number', description: 'Fire once, this many minutes from now.', required: false },
      { name: 'every_minutes', type: 'number', description: 'Fire every so many minutes; with check_command, how often to check. At least 1.', required: false },
      { name: 'cron', type: 'string', description: 'Fire on a 5-field cron expression in the server\'s local time, e.g. "0 9 * * 1-5".', required: false },
      { name: 'check_command', type: 'string', description: 'Makes it a hook: the condition, as a shell command. Keep it quick and free of side effects, e.g. "gh run view 123 --json status -q .status | grep -q completed".', required: false },
      { name: 'check_cwd', type: 'string', description: 'Where check_command runs (default: your working directory).', required: false },
      { name: 'check_timeout_seconds', type: 'number', description: 'Stop a check after this long (default 60, at most 600).', required: false },
      { name: 'fire_when', type: 'string', description: 'success (default: exit code 0), failure (any other exit code) or change (its output differs from the last check\'s).', required: false, enum: ['success', 'failure', 'change'] },
      { name: 'repeat', type: 'boolean', description: 'For a hook: keep watching after it fired (default false).', required: false },
      { name: 'max_runs', type: 'number', description: 'Finish after firing this many times.', required: false },
      { name: 'action', type: 'string', description: 'message (default): write to a session. chat: start a new chat in the project, with a clean context.', required: false, enum: ['message', 'chat'] },
      { name: 'session_id', type: 'string', description: 'For message: the session to write to (default: this one).', required: false },
      { name: 'connection_id', type: 'string', description: 'For chat: the connection it runs on (default: the starred one).', required: false },
      { name: 'directory', type: 'string', description: 'For chat: the absolute path it works in (default: the project\'s directory, else yours).', required: false },
      { name: 'project_id', type: 'string', description: 'File the job under another project; only from a session in General.', required: false },
      { name: 'task_id', type: 'string', description: 'File the job under this task of the project.', required: false },
    ],
    executor: (args) => answer(async (jobs) => ({ job: brief(await jobs.create(jobInputOf(args))) })),
  }, list, {
    name: JOB_UPDATE_TOOL_NAME,
    description: 'Pause, resume, reword or delete a scheduled job (job_list shows ids). Delete a job once it has no more use.',
    readOnly: false,
    parameters: [
      { name: 'id', type: 'string', description: 'The job.', required: true },
      { name: 'action', type: 'string', description: 'pause, resume, edit (with name and/or prompt) or delete.', required: true, enum: ['pause', 'resume', 'edit', 'delete'] },
      { name: 'name', type: 'string', description: 'For edit: the new name.', required: false },
      { name: 'prompt', type: 'string', description: 'For edit: the new prompt.', required: false },
    ],
    executor: (args) => answer(async (jobs) => {
      const id = str(args.id);
      if (!id) throw new Error('`id` is required (job_list shows ids).');
      switch (str(args.action)) {
        case 'delete': await jobs.remove(id); return { deleted: id };
        case 'pause': return { job: brief(await jobs.update(id, { status: 'paused' })) };
        case 'resume': return { job: brief(await jobs.update(id, { status: 'active' })) };
        case 'edit': return { job: brief(await jobs.update(id, { name: str(args.name), prompt: str(args.prompt) })) };
        default: throw new Error('`action` is pause, resume, edit or delete.');
      }
    }),
  }];
}

export function createJobsPlugin(): NativePlugin {
  const tools = createJobsTools();
  return {
    name: 'jobs',
    version: '0.1.0',
    description: 'Scheduled jobs: timers, and hooks that check a condition every few minutes, which write to a session or start a chat. '
      + `Tools: ${tools.map((tool) => tool.name).join(', ')}.`,
    abilities: { 'job:read': [JOB_LIST_TOOL_NAME], 'job:write': [JOB_CREATE_TOOL_NAME, JOB_UPDATE_TOOL_NAME] },
    tools,
  };
}
