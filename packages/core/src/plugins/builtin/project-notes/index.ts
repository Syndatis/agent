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
  const notes = readNotes(cwd).trim();
  const agents = readAgentsMd(cwd).trim();
  let prompt = basePrompt;

  if (notes) {
    const capped = notes.length > notesCap
      ? `${notes.slice(0, notesCap)}\n…[notes truncated in prompt — read the rest with notes_read]`
      : notes;
    prompt +=
      `\n\n<project-notes source=".synagent/notes.md">\n${capped}\n</project-notes>\n` +
      `The project-notes block above is your PERSISTENT memory for this project; it survives ` +
      `context compaction. Honor everything under "Constraints" unconditionally. Record new user ` +
      `constraints, verified findings, decisions and progress with the notes tools as they happen.`;
  }

  if (agents) {
    const capped = agents.length > agentsMdCap
      ? `${agents.slice(0, agentsMdCap)}\n…[AGENTS.md truncated in prompt — read the file for the rest]`
      : agents;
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
