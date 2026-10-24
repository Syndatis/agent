/**
 * What to call a tool call in a transcript, in place of its raw name.
 *
 * The model's own one-line `wfDescription` (descriptive mode) comes first. A
 * Claude Code or Codex call never has one: those CLIs are not ours to narrate.
 * So for them, the description their tool carries (Claude Code's Bash, Agent
 * and Monitor take one), else a short account of what the call touches — the
 * file read, the command run, the question asked. A transcript of a delegate
 * read as a column of `Bash`, `Read`, `command_execution`, and following an
 * agent meant opening every call.
 *
 * Undefined when there is nothing better than the name.
 */

const DESCRIBED = new Set(['Bash', 'PowerShell', 'Monitor', 'Agent', 'Task']);

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** One line, at most `max` characters. */
function clip(value: string, max = 100): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The last two segments of a path: enough to recognise, short enough to read. */
function shortPath(value: unknown): string | undefined {
  const path = text(value);
  if (!path) return undefined;
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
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
  const path = shortPath(value);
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
      const where = shortPath(a.path);
      return `Search for "${clip(pattern, 60)}"${where ? ` in ${where}` : ''}`;
    }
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

export function describeToolCall(name: string | undefined, args: unknown): string | undefined {
  const tool = name ?? '';
  if (typeof args === 'string') {
    // Codex reports a command run as the command line itself.
    return tool === 'command_execution' ? command(args) : undefined;
  }
  if (!args || typeof args !== 'object') return undefined;
  const a = args as Record<string, unknown>;
  const narrated = text(a.wfDescription);
  if (narrated) return narrated;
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
      .map((c) => (c && typeof c === 'object' ? shortPath((c as Record<string, unknown>).path) : undefined))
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
