/**
 * `project-notes` — persistent, condensation-proof project memory.
 *
 * Notes live in `<project>/.synagent/notes.md` as a plain Markdown file
 * with `## Section` headings. Born from the audiogen postmortem: eight
 * context condensations at 98–99.6% loss ate user constraints (the venv
 * rule was violated twice AFTER being given), forced the same bug class
 * to be re-debugged five times, and ended the session in literal amnesia
 * ("the summary is empty") — while zero notes were ever written.
 *
 * Three tools:
 *  - notes_read           — the whole file (or one section)
 *  - notes_append         — add a bullet/paragraph to a section (creates it)
 *  - notes_set_section    — replace one section's body wholesale
 *
 * The file itself is the durability mechanism; the companion server-side
 * integration injects its content into the chat's SYSTEM prompt each
 * turn, so it survives every condensation by construction.
 *
 * Conventional sections (created on first use, any section name works):
 * Constraints, Decisions, Findings, Progress, Known Issues.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import type { NativePlugin } from '../../types.js';
import { atomicWriteProjectFile, requireProjectCwd } from '../project-storage.js';

export const PROJECT_NOTES_ABILITY = 'project:notes';

/** Project-relative location of the notes file. */
export const NOTES_RELATIVE_PATH = path.join('.synagent', 'notes.md');

const FILE_HEADER =
  '# Project Notes\n\n' +
  '> Persistent agent memory for this project. Survives context compaction,\n' +
  '> session restarts and model switches — record anything that must not be\n' +
  '> forgotten: user constraints, verified findings, decisions, progress.\n';

/** Resolve the notes path for the current effective working directory. */
export function notesPathFor(cwd: string): string {
  return path.join(cwd, NOTES_RELATIVE_PATH);
}

/** Read the notes file; empty string when absent. */
export function readNotes(cwd: string): string {
  try {
    return fs.readFileSync(notesPathFor(cwd), 'utf8');
  } catch {
    return '';
  }
}

/** Project-relative filename for the project guidance document. */
export const AGENTS_MD_FILENAME = 'AGENTS.md';

/** Resolve the AGENTS.md path for a project directory. */
export function agentsMdPathFor(cwd: string): string {
  return path.join(cwd, AGENTS_MD_FILENAME);
}

/**
 * Read AGENTS.md from the project directory; empty string when absent.
 * AGENTS.md carries the project's conventions, commands and architecture
 * guidance; chat sessions append it to the model's SYSTEM prompt whenever
 * the file exists in the project directory.
 */
export function readAgentsMd(cwd: string): string {
  try {
    return fs.readFileSync(agentsMdPathFor(cwd), 'utf8');
  } catch {
    return '';
  }
}

export interface ProjectContextPrompt {
  prompt: string;
  hasNotes: boolean;
  hasAgentsMd: boolean;
}

interface Heading {
  /** 1-based line number in the file. */
  line: number;
  level: number;
  text: string;
}

/** Markdown headings outside code fences (a `# Build` in a bash block is not one). */
function scanHeadings(lines: string[], firstLine: number): Heading[] {
  const headings: Heading[] = [];
  let fence: string | null = null;
  lines.forEach((line, i) => {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return;
    }
    if (fence !== null) return;
    const heading = /^(#{1,6})[ \t]+\S/.exec(line);
    if (heading) headings.push({ line: firstLine + i, level: heading[1].length, text: line.trim() });
  });
  return headings;
}

/**
 * Headings as `L<line> <heading>` lines within `budget` characters: deeper
 * levels are dropped first, then the list is cut, and what was left out is
 * counted so the reader knows the map is partial.
 */
function formatOutline(headings: Heading[], budget: number): string {
  budget = Math.max(0, budget);
  if (!headings.length) return '';
  const entry = (h: Heading) => `L${h.line} ${h.text}`;
  const minLevel = Math.min(...headings.map((h) => h.level));
  for (let maxLevel = 6; maxLevel >= minLevel; maxLevel--) {
    const kept = headings.filter((h) => h.level <= maxLevel);
    const dropped = headings.length - kept.length;
    const text = kept.map(entry).join('\n') + (dropped ? `\n(+${dropped} deeper headings)` : '');
    if (text.length <= budget) return text;
  }
  const out: string[] = [];
  let used = 0;
  for (const h of headings.filter((h) => h.level === minLevel)) {
    if (used + entry(h).length + 1 > budget - 30) break;
    out.push(entry(h));
    used += entry(h).length + 1;
  }
  out.push(`(+${headings.length - out.length} more headings)`);
  return out.join('\n').slice(0, budget);
}

/** Leading lines `text.trim()` removed, so line numbers match the file. */
function leadingLineCount(raw: string): number {
  const lead = raw.length - raw.trimStart().length;
  let count = 0;
  for (let i = 0; i < lead; i++) if (raw[i] === '\n') count++;
  return count;
}

/** Room each cut notes section reserves for its marker. */
const NOTES_MARKER_RESERVE = 400;

interface NotesBlock {
  /** 0-based index of the block's first line in the trimmed text. */
  start: number;
  lines: string[];
  /** Kept whole: the preamble and `## Constraints`. */
  pinned: boolean;
  size: number;
  allot: number;
}

/**
 * Fit notes over the cap section by section. Notes grow by appending to the
 * END of a section (`notes_append`), so the newest entries are each section's
 * last lines: the preamble and Constraints stay whole, every other section
 * keeps its heading and as many of its last lines as its share allows, and a
 * marker names the lines left out (file line numbers) and any headings in
 * them. Cutting the file's head kept the oldest findings and lost every
 * section after the cap, Progress and Known Issues included.
 */
export function fitNotesToCap(text: string, cap: number, firstLine = 1): string {
  cap = Math.max(0, Math.floor(cap));
  if (text.length <= cap) return text;
  const lines = text.split('\n');
  const sectionStarts = scanHeadings(lines, 0).filter((h) => h.level === 2).map((h) => h.line);
  const bounds = [0, ...sectionStarts.filter((s) => s > 0), lines.length];
  const blocks: NotesBlock[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const blockLines = lines.slice(bounds[i], bounds[i + 1]);
    if (!blockLines.length) continue;
    const isSection = sectionStarts.includes(bounds[i]);
    blocks.push({
      start: bounds[i],
      lines: blockLines,
      pinned: !isSection || /^##\s+constraints\b/i.test(blockLines[0]),
      size: blockLines.join('\n').length + 1,
      allot: 0,
    });
  }
  // A file that is all preamble, or whose pinned part is most of the budget,
  // is cut like any section: its newest lines are what matter.
  const pinnedSize = blocks.filter((b) => b.pinned).reduce((n, b) => n + b.size, 0);
  if (pinnedSize > cap / 2) for (const b of blocks) b.pinned = false;

  const open = blocks.filter((b) => !b.pinned).sort((a, b) => a.size - b.size);
  let remaining = Math.max(0, cap - blocks.filter((b) => b.pinned).reduce((n, b) => n + b.size, 0));
  open.forEach((b, i) => {
    b.allot = Math.min(b.size, Math.floor(remaining / (open.length - i)));
    remaining -= b.allot;
  });

  const renderBlock = (b: NotesBlock): string => {
    if (b.pinned || b.allot >= b.size) return b.lines.join('\n');
    const isSection = sectionStarts.includes(b.start);
    const head = isSection ? b.lines[0] : '';
    const body = isSection ? b.lines.slice(1) : b.lines;
    const bodyFirst = b.start + (isSection ? 1 : 0);
    let budget = b.allot - head.length - NOTES_MARKER_RESERVE;
    let keepFrom = body.length;
    let partialLine = false;
    while (keepFrom > 0 && body[keepFrom - 1].length + 1 <= budget) {
      budget -= body[keepFrom - 1].length + 1;
      keepFrom--;
    }
    const tail = body.slice(keepFrom);
    // Keep the newest text even when the last entry occupies one huge line.
    if (!tail.length && body.length && budget >= 200) {
      keepFrom = body.length - 1;
      partialLine = true;
      tail.push(`…${body[keepFrom].slice(-(budget - 1))}`);
    }
    if (keepFrom === 0 && !partialLine) return [head, ...tail].filter(Boolean).join('\n');
    const omitted = body.slice(0, keepFrom);
    const from = firstLine + bodyFirst;
    const to = from + keepFrom - (partialLine ? 0 : 1);
    const chars = omitted.join('\n').length + (partialLine
      ? (keepFrom > 0 ? 1 : 0) + body[keepFrom].length - (tail[0].length - 1)
      : 0);
    const inner = scanHeadings(omitted, from);
    const range = from === to ? `line ${from}` : `lines ${from}-${to}`;
    let marker = `…[older entries not shown: ${range} of .synagent/notes.md (${chars.toLocaleString('en-US')} characters). ` +
      `Read them with fs_read start_line/end_line or notes_read.`;
    if (partialLine) marker += ` line ${to} partially shown.`;
    if (inner.length) marker += ` Headings there:\n${formatOutline(inner, NOTES_MARKER_RESERVE - marker.length - 20)}`;
    marker += ']';
    return [head, marker, ...tail].filter(Boolean).join('\n');
  };
  const renderAll = () => blocks.map(renderBlock).join('\n');
  let out = renderAll();
  if (out.length > cap) {
    const marker = `…[.synagent/notes.md truncated; read omitted sections with notes_read or fs_read start_line/end_line.]\n`;
    const pinned = blocks.filter((b) => b.pinned).map((b) => b.lines.join('\n')).join('\n');
    const outline = formatOutline(scanHeadings(lines, firstLine), Math.floor((cap - pinned.length) / 4));
    const prefix = `${pinned ? pinned + '\n' : ''}${marker}${outline}\n…[newest text follows]\n`;
    return prefix.length >= cap ? marker.slice(0, cap) : prefix + text.slice(-(cap - prefix.length));
  }
  // Long lines leave part of a share unused: offer it to the sections still
  // cut, one at a time, keeping an extension only while the whole fits.
  for (let pass = 0; pass < 6 && out.length < cap - 200; pass++) {
    const cut = blocks.filter((b) => !b.pinned && b.allot < b.size);
    cut.forEach((b, i) => {
      const share = Math.floor((cap - out.length) / (cut.length - i));
      if (share < 50) return;
      const prev = b.allot;
      b.allot = Math.min(b.size, b.allot + share);
      const next = renderAll();
      if (next.length > cap) b.allot = prev;
      else out = next;
    });
  }
  return out;
}

/** Room the AGENTS.md outline may take from the cap. */
const OUTLINE_SHARE = 1 / 8;

/**
 * Fit AGENTS.md over the cap: its head, then a map of everything cut — each
 * heading with its line number in the file — so the model can read the part
 * it needs by line range. It is a manual, not a log: the opening (overview,
 * commands) is what every task needs, the rest is reference.
 */
export function fitGuidanceToCap(text: string, cap: number, firstLine = 1, file = 'AGENTS.md'): string {
  cap = Math.max(0, Math.floor(cap));
  if (text.length <= cap) return text;
  if (cap < 300) return `…[${file} truncated; read with fs_read start_line/end_line.]`.slice(0, cap);
  const lines = text.split('\n');
  const headings = scanHeadings(lines, firstLine);
  const outlineBudget = Math.floor(cap * OUTLINE_SHARE);
  const render = (headBudget: number): string => {
    // Cut at a line boundary unless that would waste more than half the head.
    let cut = text.lastIndexOf('\n', headBudget);
    if (cut < headBudget / 2) cut = headBudget;
    const head = text.slice(0, cut);
    const lastKept = firstLine + head.split('\n').length - 1;
    const endsMidLine = cut < text.length && text[cut] !== '\n';
    const firstOmitted = endsMidLine ? lastKept : lastKept + 1;
    const lastLine = firstLine + lines.length - 1;
    const omitted = headings.filter((h) => h.line >= firstOmitted);
    const current = [...headings].reverse().find((h) => h.line < firstOmitted);
    const map: Heading[] = current && omitted[0]?.line !== firstOmitted
      ? [{ ...current, text: `${current.text} (continued)` }, ...omitted]
      : omitted;
    const outline = formatOutline(map, outlineBudget);
    return `${head}\n…[${file} truncated in prompt: lines ${firstOmitted}-${lastLine} ` +
      `(${(text.length - cut).toLocaleString('en-US')} characters) are not shown. ` +
      `Read the part you need with fs_read start_line/end_line on ${file}; ` +
      `what they cover, by line number:\n${outline}]`;
  };
  // The marker is paid for by the head, so the block stays within the cap.
  let headBudget = cap - outlineBudget - 300;
  let out = render(Math.max(0, headBudget));
  headBudget = cap - (out.length - out.indexOf(`\n…[${file} truncated`));
  for (let i = 0; i < 3; i++) {
    out = render(Math.max(0, headBudget));
    if (out.length <= cap) break;
    headBudget -= out.length - cap;
  }
  return out.slice(0, cap);
}

/**
 * Append condensation-proof project notes and repository guidance to a base
 * system prompt. Chat sessions and persona subagents use this same formatter,
 * so delegated work cannot silently lose the constraints governing its parent.
 */
export function appendProjectContext(
  basePrompt: string,
  cwd: string,
  options: { notesCap?: number; agentsMdCap?: number } = {},
): ProjectContextPrompt {
  const notesCap = options.notesCap ?? 24_000;
  const agentsMdCap = options.agentsMdCap ?? 24_000;
  const rawNotes = readNotes(cwd);
  const rawAgents = readAgentsMd(cwd);
  const notes = rawNotes.trim();
  const agents = rawAgents.trim();
  let prompt = basePrompt;

  if (notes) {
    const capped = fitNotesToCap(notes, notesCap, 1 + leadingLineCount(rawNotes));
    prompt +=
      `\n\n<project-notes source=".synagent/notes.md">\n${capped}\n</project-notes>\n` +
      `The project-notes block above is your PERSISTENT memory for this project; it survives ` +
      `context compaction. Honor everything under "Constraints" unconditionally. Record new user ` +
      `constraints, verified findings, decisions and progress with the notes tools as they happen.`;
  }

  if (agents) {
    const capped = fitGuidanceToCap(agents, agentsMdCap, 1 + leadingLineCount(rawAgents));
    prompt +=
      `\n\n<project-guidance source="AGENTS.md">\n${capped}\n</project-guidance>\n` +
      `The AGENTS.md block above is this project's own guidance (conventions, commands, ` +
      `architecture). Follow it for every task in this project.`;
  }

  return { prompt, hasNotes: Boolean(notes), hasAgentsMd: Boolean(agents) };
}

/**
 * Split a notes document into its `## Section` blocks. The preamble (file
 * header before the first section) is kept under the '' key.
 */
function splitSections(doc: string): Map<string, string> {
  const sections = new Map<string, string>();
  const parts = doc.split(/^## +/m);
  sections.set('', parts[0] ?? '');
  for (const part of parts.slice(1)) {
    const nl = part.indexOf('\n');
    const name = (nl === -1 ? part : part.slice(0, nl)).trim();
    const body = nl === -1 ? '' : part.slice(nl + 1);
    sections.set(name, body);
  }
  return sections;
}

function joinSections(sections: Map<string, string>): string {
  let out = sections.get('') ?? '';
  if (out && !out.endsWith('\n')) out += '\n';
  for (const [name, body] of sections) {
    if (name === '') continue;
    out += `## ${name}\n${body.replace(/\n*$/, '\n')}\n`;
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

function writeNotes(cwd: string, content: string): void {
  atomicWriteProjectFile(cwd, NOTES_RELATIVE_PATH, content);
}

function requireCwd(): string {
  return requireProjectCwd('project-notes');
}

export function createProjectNotesPlugin(): NativePlugin {
  const tools: Tool[] = [
    {
      name: 'notes_read',
      description:
        'Read the persistent project notes (.synagent/notes.md) — durable memory that survives ' +
        'context compaction and restarts. Pass `section` to read a single "## Section" block. ' +
        'Read this FIRST when (re)joining a project.',
      parameters: [
        {
          name: 'section',
          type: 'string',
          description: 'Optional section heading to read (e.g. "Constraints").',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const doc = readNotes(cwd);
        if (!doc) return '(no project notes yet — use notes_append to start them)';
        const section = typeof args.section === 'string' ? args.section.trim() : '';
        if (!section) return doc;
        const body = splitSections(doc).get(section);
        return body !== undefined
          ? `## ${section}\n${body}`
          : `(no section "${section}" — existing sections: ${[...splitSections(doc).keys()].filter(Boolean).join(', ') || 'none'})`;
      },
    },
    {
      name: 'notes_append',
      description:
        'Append an entry to a section of the persistent project notes (creates the file/section ' +
        'if missing). Use IMMEDIATELY for: user constraints ("never X", "always use Y"), verified ' +
        'findings, decisions with their rationale, and progress after each verified step. ' +
        'Conventional sections: Constraints, Decisions, Findings, Progress, Known Issues.',
      parameters: [
        {
          name: 'section',
          type: 'string',
          description: 'Section heading to append under (created if missing).',
          required: true,
        },
        {
          name: 'text',
          type: 'string',
          description: 'The entry to append — a concise bullet or short paragraph.',
          required: true,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const section = String(args.section ?? '').trim();
        const text = String(args.text ?? '').trim();
        if (!section || !text) throw new Error('Both `section` and `text` are required.');
        const doc = readNotes(cwd) || FILE_HEADER;
        const sections = splitSections(doc);
        const entry = text.startsWith('-') || text.startsWith('*') ? text : `- ${text}`;
        const prev = sections.get(section);
        sections.set(section, prev ? `${prev.replace(/\n*$/, '\n')}${entry}\n` : `${entry}\n`);
        writeNotes(cwd, joinSections(sections));
        return `Appended to "## ${section}" in ${NOTES_RELATIVE_PATH}.`;
      },
    },
    {
      name: 'notes_set_section',
      description:
        'Replace the FULL body of one section of the persistent project notes (e.g. rewrite ' +
        '"Progress" as a fresh status snapshot). Other sections are untouched.',
      parameters: [
        {
          name: 'section',
          type: 'string',
          description: 'Section heading to replace (created if missing).',
          required: true,
        },
        {
          name: 'content',
          type: 'string',
          description: 'The new full body of the section (Markdown).',
          required: true,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        const cwd = requireCwd();
        const section = String(args.section ?? '').trim();
        const content = String(args.content ?? '');
        if (!section) throw new Error('`section` is required.');
        const doc = readNotes(cwd) || FILE_HEADER;
        const sections = splitSections(doc);
        sections.set(section, `${content.replace(/\n*$/, '\n')}`);
        writeNotes(cwd, joinSections(sections));
        return `Replaced "## ${section}" in ${NOTES_RELATIVE_PATH}.`;
      },
    },
  ];

  return {
    name: 'project-notes',
    version: '0.1.0',
    description:
      'Persistent project memory in <project>/.synagent/notes.md — survives context compaction ' +
      'and restarts, and is auto-injected into the system prompt each turn. Tools: notes_read, ' +
      'notes_append, notes_set_section.',
    abilities: {
      [PROJECT_NOTES_ABILITY]: ['notes_read', 'notes_append', 'notes_set_section'],
    },
    tools,
  };
}
