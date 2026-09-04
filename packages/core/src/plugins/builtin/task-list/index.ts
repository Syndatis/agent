/**
 * `task-list` — a structured, persistent work plan for an agent.
 *
 * A richer replacement for the usual flat "todo list": tasks form a TREE
 * (so a plan can be decomposed without losing the shape of the work), each
 * carries a lifecycle STATUS, and each accumulates append-only NOTES so an
 * agent can record how the work is actually going — what it tried, what it
 * found, why something stalled — rather than only whether it finished.
 *
 * Storage is `<project>/.synagent/tasks.json`, i.e. per-project and on disk.
 * That matters for two reasons: the plugin loader is a process singleton, so
 * closure state would leak between concurrent sessions; and a plan that
 * evaporates on restart or context compaction is worse than no plan at all.
 *
 * Four tools:
 *  - task_list        — render the tree (optionally filtered / rooted)
 *  - task_add         — add one or more tasks, optionally under a parent
 *  - task_set_status  — move a task through its lifecycle (+ optional note)
 *  - task_note        — append a progress note to a task
 */
import * as fs from 'fs';
import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import type { NativePlugin } from '../../types.js';
import { atomicWriteProjectFile, requireProjectCwd } from '../project-storage.js';

export const TASK_LIST_ABILITY = 'project:tasks';

/** Project-relative location of the task file. */
export const TASKS_RELATIVE_PATH = path.join('.synagent', 'tasks.json');

/**
 * Task lifecycle.
 *
 * `cancelled` and `obsoleted` are deliberately distinct: cancelled means a
 * deliberate decision not to do it, obsoleted means the work stopped being
 * relevant (superseded, or the surrounding problem changed). Keeping both
 * preserves *why* a plan changed, which a plain delete would erase.
 */
export const TASK_STATUSES = ['pending', 'started', 'cancelled', 'obsoleted', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Statuses that mean "no longer open", used for progress counting. */
const CLOSED: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'done',
  'cancelled',
  'obsoleted',
]);

export interface TaskNote {
  at: string;
  text: string;
}

export interface TaskNode {
  id: string;
  title: string;
  status: TaskStatus;
  /** Parent task id, or null for a root task. */
  parent: string | null;
  notes: TaskNote[];
  createdAt: string;
  updatedAt: string;
}

interface TaskFile {
  version: 1;
  /** Monotonic counter behind task ids; never reused, so ids are stable. */
  nextId: number;
  tasks: TaskNode[];
}

const GLYPHS: Record<TaskStatus, string> = {
  pending: '○',
  started: '▶',
  done: '✔',
  cancelled: '✖',
  obsoleted: '⊘',
};

export function tasksPathFor(cwd: string): string {
  return path.join(cwd, TASKS_RELATIVE_PATH);
}

function emptyFile(): TaskFile {
  return { version: 1, nextId: 1, tasks: [] };
}

/** Read the task file, tolerating absence and corruption. */
export function readTasks(cwd: string): TaskFile {
  let raw: string;
  try {
    raw = fs.readFileSync(tasksPathFor(cwd), 'utf8');
  } catch {
    return emptyFile();
  }
  try {
    const parsed = JSON.parse(raw) as Partial<TaskFile>;
    if (!parsed || !Array.isArray(parsed.tasks)) return emptyFile();
    const tasks = parsed.tasks.filter(isTaskNode);
    // Never let a corrupt counter hand out an id that already exists.
    const maxSeen = tasks.reduce((max, t) => Math.max(max, idNumber(t.id)), 0);
    return {
      version: 1,
      nextId: Math.max(typeof parsed.nextId === 'number' ? parsed.nextId : 1, maxSeen + 1),
      tasks,
    };
  } catch {
    return emptyFile();
  }
}

function isTaskNode(value: unknown): value is TaskNode {
  if (!value || typeof value !== 'object') return false;
  const t = value as Partial<TaskNode>;
  return (
    typeof t.id === 'string' &&
    typeof t.title === 'string' &&
    typeof t.status === 'string' &&
    (TASK_STATUSES as readonly string[]).includes(t.status)
  );
}

function idNumber(id: string): number {
  const n = Number.parseInt(id.replace(/^t/, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

function writeTasks(cwd: string, file: TaskFile): void {
  atomicWriteProjectFile(cwd, TASKS_RELATIVE_PATH, `${JSON.stringify(file, null, 2)}\n`);
}

function requireCwd(): string {
  return requireProjectCwd('task-list');
}

function nowIso(): string {
  return new Date().toISOString();
}

function findTask(file: TaskFile, id: string): TaskNode {
  const task = file.tasks.find((t) => t.id === id);
  if (!task) {
    const known = file.tasks.map((t) => t.id).join(', ') || 'none';
    throw new Error(`No task with id "${id}". Known ids: ${known}.`);
  }
  return task;
}

function parseStatus(value: unknown): TaskStatus {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!(TASK_STATUSES as readonly string[]).includes(raw)) {
    throw new Error(`Invalid status "${value}". Use one of: ${TASK_STATUSES.join(', ')}.`);
  }
  return raw as TaskStatus;
}

/** Children of `parent`, in insertion order. */
function childrenOf(file: TaskFile, parent: string | null): TaskNode[] {
  return file.tasks.filter((t) => t.parent === parent);
}

/** Would making `parent` the parent of `id` create a cycle? */
function wouldCycle(file: TaskFile, id: string, parent: string): boolean {
  let cursor: string | null = parent;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === id) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = file.tasks.find((t) => t.id === cursor)?.parent ?? null;
  }
  return false;
}

export interface RenderOptions {
  /** Only show these statuses (and any ancestors needed to reach them). */
  statuses?: TaskStatus[];
  /** Render only this task and its descendants. */
  rootId?: string;
  /** How much note history to include per task. */
  notes?: 'none' | 'latest' | 'all';
}

/** Render the tree as an indented outline. */
export function renderTaskTree(file: TaskFile, options: RenderOptions = {}): string {
  const { statuses, rootId, notes = 'latest' } = options;

  const matches = (t: TaskNode): boolean => !statuses || statuses.includes(t.status);
  // A parent is kept when it matches OR when it leads to something that does,
  // so a filtered view still shows where the work sits in the plan.
  const keep = new Set<string>();
  const visit = (task: TaskNode): boolean => {
    const kids = childrenOf(file, task.id);
    const keptKid = kids.map(visit).some(Boolean);
    const self = matches(task);
    if (self || keptKid) keep.add(task.id);
    return self || keptKid;
  };
  const roots = rootId ? [findTask(file, rootId)] : childrenOf(file, null);
  for (const root of roots) visit(root);

  const lines: string[] = [];
  const walk = (task: TaskNode, depth: number): void => {
    if (!keep.has(task.id)) return;
    const indent = '  '.repeat(depth);
    lines.push(
      `${indent}[${task.id}] ${GLYPHS[task.status]} ${task.status.padEnd(9)} ${task.title}`,
    );
    const shown =
      notes === 'none' ? [] : notes === 'all' ? task.notes : task.notes.slice(-1);
    for (const note of shown) {
      lines.push(`${indent}      · ${note.at.slice(0, 16).replace('T', ' ')} — ${note.text}`);
    }
    for (const child of childrenOf(file, task.id)) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);

  if (lines.length === 0) return '(no matching tasks)';

  const open = file.tasks.filter((t) => !CLOSED.has(t.status)).length;
  const done = file.tasks.filter((t) => t.status === 'done').length;
  return `${lines.join('\n')}\n\n${file.tasks.length} task(s): ${done} done, ${open} open.`;
}

export function createTaskListPlugin(): NativePlugin {
  const tools: Tool[] = [
    {
      name: 'task_list',
      description:
        'Read the project task list — a persistent TREE of tasks with statuses and progress ' +
        'notes, stored in .synagent/tasks.json. Call this FIRST on a multi-step job to see ' +
        'what is already planned or in flight, and again whenever you need to re-orient.',
      parameters: [
        {
          name: 'status',
          type: 'array',
          items: { type: 'string', enum: [...TASK_STATUSES] },
          description:
            'Optional status filter. Ancestors of matching tasks are still shown for context.',
          required: false,
        },
        {
          name: 'root_id',
          type: 'string',
          description: 'Optional task id — show only that task and its subtree.',
          required: false,
        },
        {
          name: 'notes',
          type: 'string',
          enum: ['none', 'latest', 'all'],
          description: 'How much note history to include per task. Default "latest".',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const file = readTasks(cwd);
        if (file.tasks.length === 0) {
          return '(no tasks yet — use task_add to plan the work)';
        }
        const statuses = Array.isArray(args.status)
          ? (args.status as unknown[]).map(parseStatus)
          : undefined;
        const notes =
          args.notes === 'none' || args.notes === 'all' || args.notes === 'latest'
            ? args.notes
            : 'latest';
        const rootId = typeof args.root_id === 'string' && args.root_id ? args.root_id : undefined;
        return renderTaskTree(file, { statuses, rootId, notes });
      },
    },
    {
      name: 'task_add',
      description:
        'Add one or more tasks to the project task list. Pass `parent_id` to nest them under an ' +
        'existing task, which is how a plan gets decomposed into subtasks. New tasks start as ' +
        '"pending". Returns the created ids.',
      parameters: [
        {
          name: 'titles',
          type: 'array',
          items: { type: 'string' },
          description:
            'One or more task titles, added as siblings in the given order. Keep each title a ' +
            'short imperative phrase.',
          required: true,
        },
        {
          name: 'parent_id',
          type: 'string',
          description: 'Optional parent task id. Omit to add top-level tasks.',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const file = readTasks(cwd);

        const raw = Array.isArray(args.titles)
          ? (args.titles as unknown[])
          : // Tolerate a bare string: models reach for it despite the schema.
            typeof args.titles === 'string'
            ? [args.titles]
            : [];
        const titles = raw.map((t) => String(t ?? '').trim()).filter(Boolean);
        if (titles.length === 0) throw new Error('`titles` must contain at least one task title.');

        const parentId =
          typeof args.parent_id === 'string' && args.parent_id.trim()
            ? args.parent_id.trim()
            : null;
        if (parentId) findTask(file, parentId);

        const created: string[] = [];
        for (const title of titles) {
          const id = `t${file.nextId++}`;
          const at = nowIso();
          file.tasks.push({
            id,
            title,
            status: 'pending',
            parent: parentId,
            notes: [],
            createdAt: at,
            updatedAt: at,
          });
          created.push(id);
        }
        writeTasks(cwd, file);
        const where = parentId ? ` under ${parentId}` : '';
        return `Added ${created.length} task(s)${where}: ${created
          .map((id, i) => `${id} — ${titles[i]}`)
          .join('; ')}`;
      },
    },
    {
      name: 'task_set_status',
      description:
        'Set a task\'s status: pending (not started), started (in flight), done (finished), ' +
        'cancelled (deliberately not doing it), obsoleted (no longer relevant). Mark a task ' +
        '"started" when you begin it and close it out as soon as you finish — and attach a ' +
        '`note` explaining anything a reader would otherwise wonder about.',
      parameters: [
        { name: 'id', type: 'string', description: 'Task id, e.g. "t3".', required: true },
        {
          name: 'status',
          type: 'string',
          enum: [...TASK_STATUSES],
          description: 'The new status.',
          required: true,
        },
        {
          name: 'note',
          type: 'string',
          description:
            'Optional progress note recorded alongside the change — strongly encouraged for ' +
            'cancelled/obsoleted, where the reason is the whole point.',
          required: false,
        },
        {
          name: 'cascade',
          type: 'boolean',
          description:
            'Also apply this status to every descendant task. Useful when a whole branch is ' +
            'cancelled or obsoleted. Default false.',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const file = readTasks(cwd);
        const task = findTask(file, String(args.id ?? '').trim());
        const status = parseStatus(args.status);
        const note = typeof args.note === 'string' ? args.note.trim() : '';
        const at = nowIso();

        const apply = (t: TaskNode): void => {
          t.status = status;
          t.updatedAt = at;
          if (note) t.notes.push({ at, text: note });
        };

        apply(task);
        let cascaded = 0;
        if (args.cascade === true) {
          const stack = [task.id];
          while (stack.length > 0) {
            const parent = stack.pop()!;
            for (const child of childrenOf(file, parent)) {
              apply(child);
              cascaded++;
              stack.push(child.id);
            }
          }
        }

        writeTasks(cwd, file);
        const extra = cascaded > 0 ? ` (and ${cascaded} descendant task(s))` : '';
        return `${task.id} → ${status}${extra}.`;
      },
    },
    {
      name: 'task_note',
      description:
        'Append a progress note to a task without changing its status. Use this to record how ' +
        'the work is going: what you tried, what you found, what is blocking you. Notes are ' +
        'append-only and timestamped, so they read as a work log.',
      parameters: [
        { name: 'id', type: 'string', description: 'Task id, e.g. "t3".', required: true },
        {
          name: 'note',
          type: 'string',
          description: 'The note to append — a concise sentence or two.',
          required: true,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const file = readTasks(cwd);
        const task = findTask(file, String(args.id ?? '').trim());
        const text = String(args.note ?? '').trim();
        if (!text) throw new Error('`note` is required.');
        const at = nowIso();
        task.notes.push({ at, text });
        task.updatedAt = at;
        writeTasks(cwd, file);
        return `Noted on ${task.id} (${task.notes.length} note(s) total).`;
      },
    },
    {
      name: 'task_move',
      description:
        'Re-parent a task (with its subtree) under a different task, or to the top level. Use ' +
        'when the shape of the plan turns out to be wrong — prefer this over cancelling and ' +
        're-adding, which would lose the task\'s note history.',
      parameters: [
        { name: 'id', type: 'string', description: 'Task id to move.', required: true },
        {
          name: 'parent_id',
          type: 'string',
          description: 'New parent task id. Omit or pass "" to move it to the top level.',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const file = readTasks(cwd);
        const task = findTask(file, String(args.id ?? '').trim());
        const rawParent =
          typeof args.parent_id === 'string' ? args.parent_id.trim() : '';

        if (!rawParent) {
          task.parent = null;
        } else {
          findTask(file, rawParent);
          if (rawParent === task.id || wouldCycle(file, task.id, rawParent)) {
            throw new Error(`Moving ${task.id} under ${rawParent} would create a cycle.`);
          }
          task.parent = rawParent;
        }
        task.updatedAt = nowIso();
        writeTasks(cwd, file);
        return `${task.id} moved ${task.parent ? `under ${task.parent}` : 'to the top level'}.`;
      },
    },
  ];

  return {
    name: 'task-list',
    version: '0.1.0',
    description:
      'Persistent, tree-structured task list in <project>/.synagent/tasks.json, with statuses ' +
      '(pending/started/cancelled/obsoleted/done) and append-only progress notes. Tools: ' +
      'task_list, task_add, task_set_status, task_note, task_move.',
    abilities: {
      [TASK_LIST_ABILITY]: [
        'task_list',
        'task_add',
        'task_set_status',
        'task_note',
        'task_move',
      ],
    },
    tools,
  };
}
