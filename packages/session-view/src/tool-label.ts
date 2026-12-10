/**
 * What to call a tool call in a transcript, in place of its raw name.
 *
 * The model's own one-line `wfDescription` (descriptive mode) comes first. A
 * Claude Code or Codex call never has one: those CLIs are not ours to narrate.
 * So for them, the description their tool carries (Claude Code's Bash, Agent
 * and Monitor take one; Antigravity's tools carry a `toolSummary`), else a short account of what the call touches — the
 * file read, the command run, the question asked. A transcript of a delegate
 * read as a column of `Bash`, `Read`, `command_execution`, and following an
 * agent meant opening every call.
 *
 * Undefined when there is nothing better than the name.
 *
 * A TODO call (`todo_list`, `todo_add`, `todo_update`) is labelled from what it
 * did: the titles its result or its arguments carry, never a `td_` id. An
 * element named only by id takes its title from the result (`changed` lists
 * every changed element as `{id, title}`), else from
 * `ToolLabelContext.titleOf` (a surface that holds the list supplies it),
 * else it reads "an element".
 * Nothing here rewrites text the model wrote.
 */
import { clipLine, shortPath } from './text.js';

/** What a surface knows beyond the call's arguments. */
export interface ToolLabelContext {
  /** The call's result (or error), as the transcript holds it. */
  result?: unknown;
  /** The title of a TODO element, by its id. */
  titleOf?: (id: string) => string | undefined;
}

export type TodoToolName = 'todo_list' | 'todo_add' | 'todo_update';

const DESCRIBED = new Set(['Bash', 'PowerShell', 'Monitor', 'Agent', 'Task']);

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const clip = clipLine;

/** The last two segments of a path given as a tool argument. */
function pathArg(value: unknown): string | undefined {
  const path = text(value);
  return path ? shortPath(path) : undefined;
}

/** `/bin/bash -lc "rg -n x"` → `$ rg -n x`. */
function command(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const wrapped = /^(?:\/usr)?(?:\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/.exec(raw);
  const inner = wrapped ? (wrapped[1] === '"' ? wrapped[2].replace(/\\(["\\$`])/g, '$1') : wrapped[2]) : raw;
  return `$ ${clip(inner)}`;
}

function withPath(verb: string, value: unknown): string | undefined {
  const path = pathArg(value);
  return path ? `${verb} ${path}` : undefined;
}

/** The knowledge base's tools, reached natively or through the MCP bridge. */
function knowledge(tool: string, a: Record<string, unknown>): string | undefined {
  switch (tool) {
    case 'kb_query': {
      const q = text(a.question) ?? text(a.topic);
      return q ? `Ask the knowledge base: ${clip(q, 90)}` : 'Ask the knowledge base';
    }
    case 'kb_get':
      return 'Read a knowledge entry';
    case 'kb_add': {
      const title = text(a.title);
      return title ? `Record: ${clip(title, 90)}` : 'Record knowledge';
    }
    case 'kb_update': {
      const why = text(a.reason) ?? text(a.title);
      return why ? `Update knowledge: ${clip(why, 90)}` : 'Update a knowledge entry';
    }
    case 'kb_topics':
      return 'List knowledge topics';
    case 'activity_log': {
      const summary = text(a.summary);
      return summary ? `Log: ${clip(summary, 90)}` : 'Log activity';
    }
    case 'activity_query':
      return 'Read the activity log';
    case 'activity_get':
      return 'Read an activity-log entry';
    default:
      return undefined;
  }
}

const TODO_TOOLS: ReadonlySet<string> = new Set(['todo_list', 'todo_add', 'todo_update']);
const TODO_ID = /^td_[0-9a-f-]{8,}$/i;

/**
 * Which TODO tool a call is, whatever door it came through: `todo_*` in a
 * chat, `mcp__<server>__todo_*` from Claude Code, an `mcp_tool_call` item
 * naming it from Codex. Undefined for any other call.
 */
export function todoToolName(name: string | undefined, args?: unknown): TodoToolName | undefined {
  const tool = name ?? '';
  if (TODO_TOOLS.has(tool)) return tool as TodoToolName;
  if (tool === 'mcp_tool_call') {
    const inner = args && typeof args === 'object' ? text((args as Record<string, unknown>).tool) : undefined;
    return inner && TODO_TOOLS.has(inner) ? (inner as TodoToolName) : undefined;
  }
  const parts = tool.split('__');
  if (parts[0] === 'mcp' && parts.length >= 3) {
    const inner = parts.slice(2).join('__');
    return TODO_TOOLS.has(inner) ? (inner as TodoToolName) : undefined;
  }
  return undefined;
}

/**
 * The TODO tool's own answer (`{ok, …}`) inside whatever a door wrapped it in:
 * a JSON string (native), text blocks (Claude Code), a completed item with
 * `result.content` (Codex). Undefined when there is none, or it was cut short.
 */
function todoOutcome(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 5 || value == null) return undefined;
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw.startsWith('{') && !raw.startsWith('[')) return undefined;
    try {
      return todoOutcome(JSON.parse(raw), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = todoOutcome(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  const object = value as Record<string, unknown>;
  if (typeof object.ok === 'boolean') return object;
  for (const key of ['structuredContent', 'structured_content', 'result', 'content', 'text']) {
    const found = todoOutcome(object[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v))
    : [];
}

/** `a; b; and 2 more`. */
function listed(parts: string[], shown = 3): string {
  const head = parts.slice(0, shown).join('; ');
  return parts.length > shown ? `${head}; and ${parts.length - shown} more` : head;
}

/**
 * The titles a write acknowledged, by element id. `added` and `changed` carry
 * `{id, title}`: the title each element had when the write was acknowledged,
 * which a replay repeats. A result stored before `changed` carried titles
 * lists bare ids there, and names nothing.
 */
function acknowledgedTitles(outcome: Record<string, unknown> | undefined): Map<string, string> {
  const titles = new Map<string, string>();
  if (outcome?.ok !== true) return titles;
  for (const entry of [...records(outcome.added), ...records(outcome.changed)]) {
    const id = text(entry.id);
    const title = text(entry.title);
    if (id && title) titles.set(id, title);
  }
  return titles;
}

/** How a TODO element is named: its title, never its id. */
function elementName(ref: unknown, context: ToolLabelContext, acknowledged?: Map<string, string>): string | undefined {
  const value = text(ref);
  if (!value) return undefined;
  if (!TODO_ID.test(value)) return clip(value, 60);
  // What the write itself acknowledged comes first: it is the title the
  // element had then, whatever the list holds now and whether it is loaded.
  const title = acknowledged?.get(value) ?? text(context.titleOf?.(value));
  return title && !TODO_ID.test(title) ? clip(title, 60) : undefined;
}

function todoLabel(tool: TodoToolName, a: Record<string, unknown>, context: ToolLabelContext): string {
  const outcome = todoOutcome(context.result);
  const refused = outcome?.ok === false;
  if (tool === 'todo_list') {
    if (refused) return 'Read the TODO list (refused)';
    const counts = outcome?.counts && typeof outcome.counts === 'object' ? (outcome.counts as Record<string, unknown>) : undefined;
    return counts && typeof counts.open === 'number' && typeof counts.total === 'number'
      ? `Read the TODO list (${counts.open} of ${counts.total} open)`
      : 'Read the TODO list';
  }
  if (tool === 'todo_add') {
    // What was written, as the result names it; before it answers (or when it
    // refuses), what the call asked for.
    const added = outcome?.ok === true ? records(outcome.added) : [];
    const titles = (added.length ? added : records(a.items))
      .map((item) => text(item.title))
      .filter((title): title is string => !!title)
      .map((title) => clip(title, 60));
    const verb = refused ? 'Add to the TODO (refused)' : outcome?.replayed === true ? 'Add to the TODO (already recorded)' : 'Add to the TODO';
    return titles.length ? clip(`${verb}: ${listed(titles)}`, 160) : verb;
  }
  const changes = records(a.changes);
  const acknowledged = acknowledgedTitles(outcome);
  const parts = changes.map((change) => {
    const name = elementName(change.ref, context, acknowledged) ?? elementName(change.title, context, acknowledged);
    const status = text(change.status)?.replace(/_/g, ' ');
    if (!name) return undefined;
    if (status) return `${name} → ${status}`;
    if (text(change.note) || text(change.outcome)) return `note on ${name}`;
    return name;
  });
  const named = parts.filter((part): part is string => !!part);
  const suffix = refused ? ' (refused)' : outcome?.replayed === true ? ' (already recorded)' : '';
  if (named.length === 0) {
    if (changes.length === 1) {
      const status = text(changes[0].status)?.replace(/_/g, ' ');
      return `Update a TODO element${status ? ` → ${status}` : ''}${suffix}`;
    }
    return changes.length > 1 ? `Update ${changes.length} TODO elements${suffix}` : `Update the TODO${suffix}`;
  }
  const unnamed = parts.length - named.length;
  const body = listed(named) + (unnamed > 0 && named.length <= 3 ? `; and ${unnamed} more` : '');
  return clip(`${refused ? 'TODO (refused)' : outcome?.replayed === true ? 'TODO (already recorded)' : 'TODO'}: ${body}`, 160);
}

/** A Claude Code built-in, or one of our native tools without narration. */
function byTool(tool: string, a: Record<string, unknown>): string | undefined {
  switch (tool) {
    case 'Read':
    case 'fs_read':
      return withPath('Read', a.file_path ?? a.path);
    case 'Write':
    case 'fs_write':
      return withPath('Write', a.file_path ?? a.path);
    case 'Edit':
    case 'MultiEdit':
    case 'fs_edit':
      return withPath('Edit', a.file_path ?? a.path);
    case 'NotebookEdit':
      return withPath('Edit', a.notebook_path);
    case 'Grep':
    case 'fs_search': {
      const pattern = text(a.pattern);
      if (!pattern) return undefined;
      const where = pathArg(a.path);
      return `Search for "${clip(pattern, 60)}"${where ? ` in ${where}` : ''}`;
    }
    case 'fs_cwd':
      return withPath('Move to', a.path) ?? 'Show the working directory';
    case 'Glob':
    case 'fs_glob': {
      const pattern = text(a.pattern);
      return pattern ? `Find ${clip(pattern, 80)}` : undefined;
    }
    case 'Bash':
    case 'shell_exec':
      return command(a.command);
    case 'WebFetch':
    case 'fetch_content': {
      const url = text(a.url);
      return url ? `Fetch ${clip(url, 90)}` : undefined;
    }
    case 'WebSearch':
    case 'web_search':
    case 'web_search_call': {
      const query = text(a.query);
      return query ? `Search the web: ${clip(query, 80)}` : undefined;
    }
    case 'TaskCreate': {
      const subject = text(a.subject);
      return subject ? `New task: ${clip(subject, 90)}` : undefined;
    }
    case 'TaskUpdate': {
      const status = text(a.status);
      return status ? `Task ${text(a.taskId) ?? ''}: ${status}`.replace(/ :/, ':') : undefined;
    }
    case 'TodoWrite':
      return 'Update the to-do list';
    case 'ToolSearch': {
      const query = text(a.query);
      return query ? `Look up tools: ${clip(query.replace(/^select:/, ''), 80)}` : undefined;
    }
    case 'SendMessage': {
      const to = text(a.to) ?? text(a.recipient);
      return to ? `Message ${clip(to, 40)}` : undefined;
    }
    default:
      return knowledge(tool, a);
  }
}

export function describeToolCall(name: string | undefined, args: unknown, context: ToolLabelContext = {}): string | undefined {
  const tool = name ?? '';
  if (typeof args === 'string') {
    // Codex reports a command run as the command line itself.
    return tool === 'command_execution' ? command(args) : undefined;
  }
  // A TODO call says what it did to the list, in titles. This comes before the
  // model's narration: the label is built from the result, and a narration may
  // name an element by its id.
  const todo = todoToolName(tool, args);
  if (todo) {
    const object = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    const own = tool === 'mcp_tool_call' && object.arguments && typeof object.arguments === 'object'
      ? (object.arguments as Record<string, unknown>)
      : object;
    return todoLabel(todo, own, context);
  }
  if (!args || typeof args !== 'object') return undefined;
  const a = args as Record<string, unknown>;
  const narrated = text(a.wfDescription);
  if (narrated) return narrated;
  // Antigravity's tools carry their own one-line account of the call ("List directory contents"), whatever the tool.
  const summarised = text(a.toolSummary);
  if (summarised) return clip(summarised, 140);
  if (DESCRIBED.has(tool)) {
    const own = text(a.description);
    if (own) return clip(own, 140);
  }
  if (tool === 'mcp_tool_call') {
    // Codex: {server, tool, arguments}.
    const inner = text(a.tool);
    if (!inner) return undefined;
    const nested = a.arguments && typeof a.arguments === 'object' ? (a.arguments as Record<string, unknown>) : {};
    return knowledge(inner, nested) ?? inner;
  }
  if (tool === 'file_change' && Array.isArray(a.changes)) {
    const paths = a.changes
      .map((c) => (c && typeof c === 'object' ? pathArg((c as Record<string, unknown>).path) : undefined))
      .filter((p): p is string => !!p);
    if (paths.length === 0) return undefined;
    return `Edit ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${paths.length - 3} more` : ''}`;
  }
  // Claude Code names an MCP tool mcp__<server>__<tool>.
  const parts = tool.split('__');
  if (parts[0] === 'mcp' && parts.length >= 3) {
    const inner = parts.slice(2).join('__');
    return byTool(inner, a) ?? inner;
  }
  return byTool(tool, a);
}
