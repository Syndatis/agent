/**
 * `project-notes` — persistent, condensation-proof project memory.
 *
 * Notes live in `<project>/.synagent/notes.md` as a plain Markdown file
 * with `## Section` headings. Context compaction loses detail, user
 * constraints included; a file the agent writes as it works, and that is
 * put back into the prompt every turn, does not.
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
import * as os from 'os';
import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { homeDirectory, projectDirectories } from '../../../lib/project-directories.js';
import type { NativePlugin } from '../../types.js';
import { atomicWriteProjectFile, requireProjectCwd } from '../project-storage.js';

const PROJECT_NOTES_ABILITY = 'project:notes';

/** Project-relative location of the notes file. */
export const NOTES_RELATIVE_PATH = path.join('.synagent', 'notes.md');

const FILE_HEADER =
  '# Project Notes\n\n' +
  '> Persistent agent memory for this project. Survives context compaction,\n' +
  '> session restarts and model switches — record anything that must not be\n' +
  '> forgotten: user constraints, verified findings, decisions, progress.\n';

/** Resolve the notes path for the current effective working directory. */
function notesPathFor(cwd: string): string {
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

/**
 * The project's instruction files, in the order they are read in each
 * directory. AGENTS.md is the cross-tool convention (Codex reads it); CLAUDE.md
 * and `.claude/CLAUDE.md` are Claude Code's, and so is CLAUDE.local.md, the
 * personal, usually gitignored file read last so it can refine the shared ones.
 * A repository often keeps several.
 */
const GUIDANCE_FILENAMES = ['AGENTS.md', 'CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'] as const;

/** The guidance files Claude Code loads by itself when it runs with the project's settings. */
export const CLAUDE_CODE_GUIDANCE_FILES: readonly string[] = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'];

export interface GuidanceFile {
  /** Path relative to the working directory: what fs_read takes. */
  label: string;
  /** Which kind of file it is (`AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`). */
  name: string;
  path: string;
  raw: string;
}

/** Directories whose instruction files apply to `cwd`: see {@link projectDirectories}. */
const guidanceDirectories = projectDirectories;

function realPath(file: string): string {
  try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

/** Where an `@path` import line points, resolved against the importing file's folder. */
function importTarget(line: string, dir: string): string | undefined {
  const target = /^@(\S+)$/.exec(line.trim())?.[1];
  if (!target) return undefined;
  return realPath(target.startsWith('~/') ? path.join(os.homedir(), target.slice(2)) : path.resolve(dir, target));
}

/**
 * A file that is nothing but `@path` imports of files already read (the
 * usual `CLAUDE.md` holding `@AGENTS.md`) adds nothing.
 */
function onlyImportsOf(raw: string, dir: string, seen: Set<string>): boolean {
  const lines = raw.split('\n').map((l) => l.trim()).filter((l) => l && !/^<!--.*-->$/.test(l));
  if (!lines.length) return false;
  return lines.every((line) => {
    const target = importTarget(line, dir);
    return target !== undefined && seen.has(target);
  });
}

function readGuidanceFile(file: string): string | undefined {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

export interface ReadGuidanceOptions {
  /**
   * File names (from {@link GUIDANCE_FILENAMES}) the agent's own CLI already
   * loads: they are not returned, and neither is a file that copies, links
   * or is imported by one of them. Claude Code loads CLAUDE.md, Codex AGENTS.md.
   */
  loadedNatively?: readonly string[];
}

/**
 * AGENTS.md, CLAUDE.md and CLAUDE.local.md files that apply to `cwd`, root first. A file is
 * read once: a symlink to one already read, a copy of one (same text), or a
 * file that only imports them is left out.
 */
export function readProjectGuidance(cwd: string, options: ReadGuidanceOptions = {}): GuidanceFile[] {
  const out: GuidanceFile[] = [];
  const seenPaths = new Set<string>();
  const seenTexts = new Set<string>();
  const native = new Set(options.loadedNatively ?? []);
  const dirs = guidanceDirectories(cwd);
  // What the CLI loads by itself counts as read, imports included.
  for (const dir of dirs) {
    for (const name of GUIDANCE_FILENAMES.filter((n) => native.has(n))) {
      const file = path.join(dir, name);
      const raw = readGuidanceFile(file);
      if (raw === undefined) continue;
      seenPaths.add(realPath(file));
      if (raw.trim()) seenTexts.add(raw.trim());
      for (const line of raw.split('\n')) {
        const target = importTarget(line, path.dirname(file));
        if (target) seenPaths.add(target);
      }
    }
  }
  const home = homeDirectory();
  for (const dir of dirs) {
    for (const name of GUIDANCE_FILENAMES.filter((n) => !native.has(n))) {
      // `~/.claude/CLAUDE.md` is the user's own Claude Code memory, not a project's.
      if (dir === home && name.startsWith(`.claude${path.sep}`)) continue;
      const file = path.join(dir, name);
      const raw = readGuidanceFile(file);
      if (raw === undefined) continue;
      const real = realPath(file);
      const text = raw.trim();
      if (!text || seenPaths.has(real) || seenTexts.has(text) || onlyImportsOf(raw, path.dirname(file), seenPaths)) {
        seenPaths.add(real);
        continue;
      }
      seenPaths.add(real);
      seenTexts.add(text);
      out.push({ label: path.relative(path.resolve(cwd), file) || name, name, path: file, raw });
    }
  }
  return out;
}

/** `a`, `a and b`, `a, b and c`. */
function listed(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items.join('');
}

/**
 * Split `total` characters over files of these sizes, none above `perFile`:
 * the smallest are given what they need, the rest share what is left.
 */
function allotGuidance(sizes: number[], perFile: number, total: number): number[] {
  const allot = sizes.map(() => 0);
  const order = sizes.map((size, i) => ({ size, i })).sort((a, b) => a.size - b.size);
  let remaining = total;
  order.forEach(({ size, i }, k) => {
    allot[i] = Math.max(0, Math.min(size, perFile, Math.floor(remaining / (order.length - k))));
    remaining -= allot[i];
  });
  return allot;
}

/** Room each guidance block's wrapper takes beyond the file's text. */
const GUIDANCE_WRAPPER = 80;

/**
 * The project's instruction files as prompt blocks, fitted to the budget, with
 * the line telling the model how to treat them. Empty when there are none.
 */
export function renderProjectGuidance(
  cwd: string,
  options: { perFileCap?: number; totalCap?: number; files?: GuidanceFile[] } & ReadGuidanceOptions = {},
): { text: string; files: GuidanceFile[] } {
  const files = options.files ?? readProjectGuidance(cwd, options);
  if (!files.length) return { text: '', files };
  const perFile = options.perFileCap ?? 24_000;
  const total = Math.max(perFile, options.totalCap ?? 32_000);
  const caps = allotGuidance(files.map((f) => f.raw.trim().length), perFile,
    Math.max(0, total - GUIDANCE_WRAPPER * files.length));
  const blocks = files.map((file, i) => {
    const capped = fitGuidanceToCap(file.raw.trim(), Math.max(caps[i], 300), 1 + leadingLineCount(file.raw), file.label);
    return `<project-guidance source="${file.label}">\n${capped}\n</project-guidance>`;
  });
  const kinds = [...new Set(files.map((f) => path.basename(f.name)))];
  const names = listed(kinds);
  const claudeKinds = kinds.filter((k) => k.startsWith('CLAUDE'));
  const claude = claudeKinds.length
    ? ` ${listed(claudeKinds)} ${claudeKinds.length > 1 ? 'are' : 'is'} written for Claude Code and ${claudeKinds.length > 1 ? 'apply' : 'applies'} ` +
      `to you all the same; an \`@path\` line in ${claudeKinds.length > 1 ? 'one' : 'it'} names another file to read when it is relevant.`
    : '';
  return {
    files,
    text: `${blocks.join('\n')}\n` +
      `The project-guidance ${files.length > 1 ? 'blocks' : 'block'} above ${files.length > 1 ? 'are' : 'is'} this project's own ` +
      `${names} from the project folder. Treat ${files.length > 1 ? 'them' : 'it'} as guidelines for every task here: ` +
      `follow ${files.length > 1 ? 'their' : 'its'} conventions, commands and constraints unless the user's rules or the ` +
      `user's own request say otherwise.${claude}`,
  };
}

export interface ProjectContextPrompt {
  prompt: string;
  hasNotes: boolean;
  /** Whether any project guidance file (AGENTS.md, CLAUDE.md, CLAUDE.local.md) was added. */
  hasAgentsMd: boolean;
  /** The guidance files added, relative to the working directory. */
  guidanceFiles: string[];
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
  options: { notesCap?: number; agentsMdCap?: number; guidanceCap?: number } = {},
): ProjectContextPrompt {
  const notesCap = options.notesCap ?? 24_000;
  const rawNotes = readNotes(cwd);
  const notes = rawNotes.trim();
  let prompt = basePrompt;

  if (notes) {
    const capped = fitNotesToCap(notes, notesCap, 1 + leadingLineCount(rawNotes));
    prompt +=
      `\n\n<project-notes source=".synagent/notes.md">\n${capped}\n</project-notes>\n` +
      `The project-notes block above is your PERSISTENT memory for this project; it survives ` +
      `context compaction. Honor everything under "Constraints" unconditionally. Record new user ` +
      `constraints, verified findings, decisions and progress with the notes tools as they happen.`;
  }

  const guidance = renderProjectGuidance(cwd, { perFileCap: options.agentsMdCap, totalCap: options.guidanceCap });
  if (guidance.text) prompt += `\n\n${guidance.text}`;

  return {
    prompt,
    hasNotes: Boolean(notes),
    hasAgentsMd: guidance.files.length > 0,
    guidanceFiles: guidance.files.map((f) => f.label),
  };
}

/** Marks a system prompt that already carries the project's guidance files. */
export const PROJECT_GUIDANCE_MARKER = '<project-guidance source="';

interface NotesSection {
  name: string;
  /** 0-based index of the `## ` heading line. */
  start: number;
  /** 0-based index one past the section's last line. */
  end: number;
}

/**
 * The `## Section` blocks of a notes document, in file order. Headings inside
 * code fences do not start a section; a name may appear more than once.
 */
function notesSections(lines: string[]): NotesSection[] {
  const starts = scanHeadings(lines, 0).filter((h) => h.level === 2);
  return starts.map((h, i) => ({
    name: h.text.replace(/^##\s+/, '').replace(/\s+#*\s*$/, '').trim(),
    start: h.line,
    end: i + 1 < starts.length ? starts[i + 1].line : lines.length,
  }));
}

/** One section's body lines without the blank lines that close it. */
function sectionBody(lines: string[], section: NotesSection): string[] {
  const body = lines.slice(section.start + 1, section.end);
  while (body.length && !body[body.length - 1].trim()) body.pop();
  return body;
}

/** The text of every section named `name`, joined: a repeated heading holds one section. */
function readSection(doc: string, name: string): string | undefined {
  const lines = doc.split('\n');
  const matching = notesSections(lines).filter((s) => s.name === name);
  if (!matching.length) return undefined;
  return `${matching.map((s) => sectionBody(lines, s).join('\n')).filter((b) => b.trim()).join('\n')}\n`;
}

/** A doc with `## name` and `body` added at its end. */
function addSection(doc: string, name: string, body: string): string {
  const base = doc.replace(/\n*$/, '');
  return `${base}${base ? '\n\n' : ''}## ${name}\n${body.replace(/\n*$/, '')}\n`;
}

/** `entry` added after the last line of the last section named `name`, or as a new section. */
function appendToSection(doc: string, name: string, entry: string): string {
  const lines = doc.split('\n');
  const target = notesSections(lines).filter((s) => s.name === name).at(-1);
  if (!target) return addSection(doc, name, entry);
  const insertAt = target.start + 1 + sectionBody(lines, target).length;
  lines.splice(insertAt, 0, ...entry.replace(/\n*$/, '').split('\n'));
  return lines.join('\n');
}

/**
 * The doc with the body of `name` replaced: the first section of that name
 * keeps its place and takes `body`, later ones of the same name are removed,
 * since what notes_read showed as the section was all of them together.
 */
function replaceSection(doc: string, name: string, body: string): string {
  const lines = doc.split('\n');
  const matching = notesSections(lines).filter((s) => s.name === name);
  if (!matching.length) return addSection(doc, name, body);
  const replacement = [...body.replace(/\n*$/, '').split('\n'), ''];
  for (const section of [...matching].reverse()) {
    const isFirst = section === matching[0];
    const last = section.end === lines.length;
    if (isFirst) lines.splice(section.start + 1, section.end - section.start - 1, ...(last ? replacement.slice(0, -1) : replacement));
    else lines.splice(section.start, section.end - section.start);
  }
  return `${lines.join('\n').replace(/\n*$/, '')}\n`;
}

/**
 * Why `text` cannot go into a section as it is, if it cannot: a `#` or `##`
 * heading outside a code fence would start a section of its own and break the
 * file's structure.
 */
function headingRefusal(text: string, field: string): string | undefined {
  const heading = scanHeadings(text.split('\n'), 1).find((h) => h.level <= 2);
  if (!heading) return undefined;
  return `\`${field}\` contains the heading "${heading.text}" (line ${heading.line}), which would start a new section. ` +
    'Write one entry per call with notes_append, name its section in `section`, and use ### for sub-headings.';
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
      readOnly: true,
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
        const body = readSection(doc, section);
        const names = [...new Set(notesSections(doc.split('\n')).map((s) => s.name))];
        return body !== undefined
          ? `## ${section}\n${body}`
          : `(no section "${section}" — existing sections: ${names.join(', ') || 'none'})`;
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
        const refusal = headingRefusal(text, 'text');
        if (refusal) throw new Error(refusal);
        const doc = readNotes(cwd) || FILE_HEADER;
        const entry = text.startsWith('-') || text.startsWith('*') ? text : `- ${text}`;
        writeNotes(cwd, appendToSection(doc, section, entry));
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
        // A body that repeats its own heading is the body under it.
        const body = content.replace(/^\s*##[ \t]+(.*)\n?/, (line, name: string) => (name.trim() === section ? '' : line));
        const refusal = headingRefusal(body, 'content');
        if (refusal) throw new Error(refusal);
        const doc = readNotes(cwd) || FILE_HEADER;
        writeNotes(cwd, replaceSection(doc, section, body));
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
