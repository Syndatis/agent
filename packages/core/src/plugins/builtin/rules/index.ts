/**
 * Tools over the user's standing rules (`services/rules.ts`): add, modify or
 * remove a global or project rule, and list them. Every chat carries all four
 * (`SessionManager.attachToolSources`); persona subagents the list tools, and
 * the set tools unless they run read-only. Workflow states get them through
 * `rules:read` / `rules:write`.
 */
import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSessionContext } from '../../../lib/session-context.js';
import { getRulesStore, MAX_RULE_CHARS, type Rule, type RuleTarget } from '../../../services/rules.js';
import { getWorkspaceRegistry, getWorkspaceScope } from '../../../services/workspace/index.js';
import type { NativePlugin } from '../../types.js';

export const RULES_READ_ABILITY = 'rules:read';
export const RULES_WRITE_ABILITY = 'rules:write';

export const RULE_TOOL_NAMES = {
  setGlobal: 'global_rule_set',
  listGlobal: 'global_rules_list',
  setProject: 'project_rule_set',
  listProject: 'project_rules_list',
} as const;

function ok(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload });
}

function fail(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function shown(rule: Rule): Record<string, unknown> {
  return { id: rule.id, text: rule.text, updatedAt: rule.updatedAt };
}

/**
 * The project a project rule is for: the one named (id or name), else the
 * session's own.
 */
function resolveProject(value: unknown): { id: string; name: string } | { error: string } {
  const registry = getWorkspaceRegistry();
  const named = str(value);
  if (!named) {
    const scope = getWorkspaceScope();
    const project = scope ? registry.getProject(scope.projectId) : undefined;
    return project
      ? { id: project.id, name: project.name }
      : { error: 'This session is not filed under a project; name one with `project`.' };
  }
  const all = registry.listProjects({ includeArchived: true });
  const project = all.find((p) => p.id === named) ?? all.find((p) => p.name.toLowerCase() === named.toLowerCase());
  return project
    ? { id: project.id, name: project.name }
    : { error: `No project '${named}'. Projects: ${all.map((p) => `${p.id} (${p.name})`).join(', ')}.` };
}

/** Add, modify or remove one rule; the shared body of both set tools. */
function setRule(target: RuleTarget, args: Record<string, unknown>, where: Record<string, unknown>): string {
  const store = getRulesStore();
  const id = str(args.id);
  if (args.remove === true) {
    if (!id) return fail('Name the rule to remove with `id`.');
    const removed = store.remove(target, id);
    return removed
      ? ok({ ...where, removed: shown(removed), rules: store.list(target).map(shown) })
      : fail(`No rule '${id}' here.`, { ...where, rules: store.list(target).map(shown) });
  }
  const text = str(args.text);
  if (!text) return fail('A rule needs `text` (or `remove: true` with an `id`).');
  const { rule, created } = store.set(target, { id, text, by: getSessionContext()?.sessionId });
  return ok({ ...where, [created ? 'added' : 'modified']: shown(rule), rules: store.list(target).map(shown) });
}

const RULE_PARAMS = [
  {
    name: 'text',
    type: 'string',
    description: `The rule, as an instruction (at most ${MAX_RULE_CHARS} characters). Required unless removing.`,
    required: false,
  },
  {
    name: 'id',
    type: 'string',
    description: 'The rule to modify or remove (from the list tool). Omit to add a new rule.',
    required: false,
  },
  {
    name: 'remove',
    type: 'boolean',
    description: 'true to delete the rule named by `id`.',
    required: false,
  },
];

const WHEN =
  'Rules are the user\'s standing instructions and ride every system prompt ahead of AGENTS.md: add, change ' +
  'or remove one only when the user asks you to. Not for findings (the knowledge base) or project notes.';

export function createRulesTools(options: { write?: boolean } = {}): Tool[] {
  const read: Tool[] = [
    {
      name: RULE_TOOL_NAMES.listGlobal,
      description: 'List the user\'s GLOBAL rules — the ones every session follows — with their ids.',
      parameters: [],
      executor: async (): Promise<string> => {
        try {
          return ok({ scope: 'global', rules: getRulesStore().list({ scope: 'global' }).map(shown) });
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      name: RULE_TOOL_NAMES.listProject,
      description:
        'List a project\'s rules — the ones every session filed under that project follows — with their ids. ' +
        'Defaults to this session\'s project.',
      parameters: [
        {
          name: 'project',
          type: 'string',
          description: 'Project id or name. Omit for this session\'s project.',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        try {
          const project = resolveProject(args.project);
          if ('error' in project) return fail(project.error);
          const store = getRulesStore();
          const others = store.projectsWithRules().filter((id) => id !== project.id);
          return ok({
            scope: 'project',
            project,
            rules: store.list({ scope: 'project', projectId: project.id }).map(shown),
            ...(others.length ? { otherProjectsWithRules: others } : {}),
          });
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },
  ];
  if (!options.write) return read;
  const write: Tool[] = [
    {
      name: RULE_TOOL_NAMES.setGlobal,
      description:
        'Add a GLOBAL rule (every session, every project follows it), or modify or remove one by `id`. ' + WHEN,
      parameters: RULE_PARAMS,
      executor: async (args: Record<string, unknown>): Promise<string> => {
        try {
          return setRule({ scope: 'global' }, args, { scope: 'global' });
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      name: RULE_TOOL_NAMES.setProject,
      description:
        'Add a PROJECT rule (every session filed under that project follows it), or modify or remove one by ' +
        '`id`. Defaults to this session\'s project; in General it applies to General\'s sessions only — use ' +
        `${RULE_TOOL_NAMES.setGlobal} for everything. ` + WHEN,
      parameters: [
        ...RULE_PARAMS,
        {
          name: 'project',
          type: 'string',
          description: 'Project id or name. Omit for this session\'s project.',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>): Promise<string> => {
        try {
          const project = resolveProject(args.project);
          if ('error' in project) return fail(project.error);
          return setRule({ scope: 'project', projectId: project.id }, args, { scope: 'project', project });
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    },
  ];
  return [...write, ...read];
}

export function createRulesPlugin(): NativePlugin {
  return {
    name: 'rules',
    description: 'The user\'s standing global and project rules: list them, and add, modify or remove one.',
    abilities: {
      [RULES_READ_ABILITY]: [RULE_TOOL_NAMES.listGlobal, RULE_TOOL_NAMES.listProject],
      [RULES_WRITE_ABILITY]: [RULE_TOOL_NAMES.setGlobal, RULE_TOOL_NAMES.setProject],
    },
    tools: createRulesTools({ write: true }),
  };
}
