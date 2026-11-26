/**
 * The user's standing rules: GLOBAL ones for every session, PROJECT ones for
 * every session filed under one workspace project. They are not knowledge
 * (claims an agent queries, supersedes and disputes) and not the checkout's
 * AGENTS.md (the repository's guidance, shared with everyone who clones it):
 * they are the user's own instructions, kept in `~/.synagent/rules.json` and
 * put into each system prompt AHEAD of AGENTS.md (`appendRules`) — chats,
 * persona subagents, workflow states and Claude Code / Codex runs alike.
 *
 * Writes are synchronous read-modify-write cycles, so two sessions in this
 * process cannot interleave one; the file is re-read whenever it changes on
 * disk, so a hand edit takes effect at the next turn.
 */
import path from 'node:path';

import { FileService } from './FileService.js';
import { slugOf } from './ids.js';
import { JsonFileStore } from './json-store.js';
import { getWorkspaceRegistry } from './workspace/index.js';

export interface Rule {
  /** Short, readable, stable: how a rule is named when it is modified. */
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  /** The session that last wrote it, when known. */
  updatedBy?: string;
}

/** Where a rule applies: every session, or every session of one project. */
export type RuleTarget = { scope: 'global' } | { scope: 'project'; projectId: string };

interface RulesFile {
  global: Rule[];
  /** Keyed by project id, with no prototype: a project may be named "constructor". */
  projects: Record<string, Rule[]>;
}

/** One rule's text is capped; it rides every system prompt. */
export const MAX_RULE_CHARS = 2_000;

/** The rendered block is capped too; the list tools show the rest. */
export const RULES_PROMPT_CAP = 12_000;

/** Marks a prompt that already carries the rules (an executor shared with a caller). */
const RULES_TAG = '<user-rules>';

export class RulesStore {
  private readonly file: JsonFileStore<RulesFile>;

  constructor(filePath: string = defaultRulesPath()) {
    this.file = new JsonFileStore(filePath, { normalise, clone, action: 'changing rules', damagedReadsEmpty: true });
  }

  list(target: RuleTarget): Rule[] {
    const data = this.read();
    if (target.scope === 'global') return [...data.global];
    return Object.hasOwn(data.projects, target.projectId) ? [...data.projects[target.projectId]] : [];
  }

  /** Projects that have rules of their own. */
  projectsWithRules(): string[] {
    return Object.entries(this.read().projects)
      .filter(([, rules]) => rules.length > 0)
      .map(([id]) => id);
  }

  /**
   * Add a rule, or replace the text of the one named `id`. A new rule takes
   * `id` when given (as a slug), else one made from its first words.
   */
  set(target: RuleTarget, input: { id?: string; text: string; by?: string }): { rule: Rule; created: boolean } {
    const text = input.text.trim();
    if (!text) throw new Error('A rule needs `text`.');
    if (text.length > MAX_RULE_CHARS) {
      throw new Error(`A rule is at most ${MAX_RULE_CHARS} characters (this one is ${text.length}); split it.`);
    }
    const data = this.file.readForWrite();
    const rules = listOf(data, target);
    const wanted = input.id?.trim() ? slug(input.id) : undefined;
    const now = new Date().toISOString();
    const existing = wanted ? rules.find((r) => r.id === wanted) : undefined;
    let rule: Rule;
    if (existing) {
      existing.text = text;
      existing.updatedAt = now;
      if (input.by) existing.updatedBy = input.by;
      else delete existing.updatedBy;
      rule = existing;
    } else {
      const base = wanted ?? slug(text.split(/\s+/).slice(0, 6).join(' '));
      let id = base;
      for (let n = 2; rules.some((r) => r.id === id); n++) id = `${base}-${n}`;
      rule = { id, text, createdAt: now, updatedAt: now, ...(input.by ? { updatedBy: input.by } : {}) };
      rules.push(rule);
    }
    this.file.write(data);
    return { rule: { ...rule }, created: !existing };
  }

  /** Remove the rule named `id`; undefined when there is none. */
  remove(target: RuleTarget, id: string): Rule | undefined {
    const data = this.file.readForWrite();
    const rules = listOf(data, target);
    const at = rules.findIndex((r) => r.id === slug(id));
    if (at < 0) return undefined;
    const [removed] = rules.splice(at, 1);
    this.file.write(data);
    return removed;
  }

  /** Drop a deleted project's rules, so a project recreated under its name starts clean. */
  removeProject(projectId: string): number {
    const data = this.file.readForWrite();
    if (!Object.hasOwn(data.projects, projectId)) return 0;
    const count = data.projects[projectId].length;
    delete data.projects[projectId];
    this.file.write(data);
    return count;
  }

  /**
   * The file as it is now, re-read whenever it changes on disk. A file that
   * does not parse reads as empty for a prompt, but refuses a write: writing
   * would replace the user's rules.
   */
  private read(): RulesFile {
    return this.file.read();
  }
}

/** `~/.synagent/rules.json`, or `SYNDATIS_RULES_FILE` (the test configs point it away from the real one). */
function defaultRulesPath(): string {
  return process.env.SYNDATIS_RULES_FILE || path.join(FileService.getSynagentDir(), 'rules.json');
}

function listOf(data: RulesFile, target: RuleTarget): Rule[] {
  if (target.scope === 'global') return data.global;
  if (!Object.hasOwn(data.projects, target.projectId)) data.projects[target.projectId] = [];
  return data.projects[target.projectId];
}

/** A readable id: lowercase words joined by dashes. */
function slug(value: string): string {
  return slugOf(value, { maxLength: 40, fallback: 'rule' });
}

function copyRules(rules: Rule[]): Rule[] {
  return rules.map((rule) => ({ ...rule }));
}

function clone(data: RulesFile): RulesFile {
  const projects = Object.create(null) as Record<string, Rule[]>;
  for (const [id, rules] of Object.entries(data.projects)) projects[id] = copyRules(rules);
  return { global: copyRules(data.global), projects };
}

function normalise(raw: unknown): RulesFile {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rules = (value: unknown): Rule[] =>
    Array.isArray(value)
      ? value
          .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
          .filter((r) => typeof r.id === 'string' && typeof r.text === 'string' && r.text.trim() !== '')
          .map((r) => ({
            id: r.id as string,
            text: r.text as string,
            createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
            updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
            ...(typeof r.updatedBy === 'string' ? { updatedBy: r.updatedBy } : {}),
          }))
      : [];
  const projects = Object.create(null) as Record<string, Rule[]>;
  if (obj.projects && typeof obj.projects === 'object') {
    for (const [id, list] of Object.entries(obj.projects as Record<string, unknown>)) projects[id] = rules(list);
  }
  return { global: rules(obj.global), projects };
}

let instance: RulesStore | null = null;

export function getRulesStore(): RulesStore {
  instance ??= new RulesStore();
  return instance;
}

/** Point the process at another store (tests). */
export function setRulesStore(store: RulesStore | null): void {
  instance = store;
}

function projectName(projectId: string): string {
  try {
    return getWorkspaceRegistry().getProject(projectId)?.name ?? projectId;
  } catch {
    return projectId;
  }
}

function bullet(rule: Rule): string {
  return `- [${rule.id}] ${rule.text.trim().replace(/\n/g, '\n  ')}`;
}

/**
 * The rules a session in `projectId` works under, as a system-prompt block;
 * empty when there are none. Global rules first, then the project's.
 */
export function renderRules(projectId?: string, store: RulesStore = getRulesStore()): string {
  const global = store.list({ scope: 'global' });
  const project = projectId ? store.list({ scope: 'project', projectId }) : [];
  if (global.length === 0 && project.length === 0) return '';
  const lines: string[] = [];
  if (global.length) {
    lines.push('Global rules (every session):', ...global.map(bullet));
  }
  if (project.length) {
    if (lines.length) lines.push('');
    lines.push(`Rules for the project "${projectName(projectId!)}" (every session in it):`, ...project.map(bullet));
  }
  let body = lines.join('\n');
  if (body.length > RULES_PROMPT_CAP) {
    body = `${body.slice(0, RULES_PROMPT_CAP)}\n…[rules truncated in the prompt — read them all with global_rules_list / project_rules_list]`;
  }
  return (
    `${RULES_TAG}\n${body}\n</user-rules>\n` +
    'The rules above are the user\'s standing instructions. Follow them in every task. They take precedence ' +
    'over AGENTS.md and any other project or repository guidance; if one conflicts with what the user asks ' +
    'in this conversation, say so and ask which applies.'
  );
}

/**
 * `basePrompt` with the rules appended — callers do this BEFORE adding
 * AGENTS.md. A prompt that already carries them (an executor a workflow
 * shares with the chat that started it) is returned as it is.
 */
export function appendRules(
  basePrompt: string,
  projectId?: string,
  store: RulesStore = getRulesStore(),
): { prompt: string; hasRules: boolean } {
  if (basePrompt.includes(RULES_TAG)) return { prompt: basePrompt, hasRules: true };
  let block = '';
  try {
    block = renderRules(projectId, store);
  } catch {
    // A rules file that cannot be read must not cost a session its prompt.
  }
  if (!block) return { prompt: basePrompt, hasRules: false };
  return { prompt: basePrompt ? `${basePrompt}\n\n${block}` : block, hasRules: true };
}
