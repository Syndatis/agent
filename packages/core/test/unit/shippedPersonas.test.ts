/**
 * Contract tests for the persona definitions shipped in
 * `packages/core/personas`, which `scripts/install.js` provisions into
 * ~/.synagent on install.
 *
 * These are data, not code, so nothing else would catch a broken one —
 * and a broken persona fails at the worst possible moment, silently: a
 * persona whose id doesn't match its filename is invisible to
 * `PersonaService.getPersona` (which resolves `personas/<id>.json`), so it
 * lists fine in the UI and then boots with an empty system prompt. That
 * exact bug shipped in coder_plus_plus.json and survived until something
 * finally provisioned it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { describe, expect, test } from 'vitest';

import { BUILTIN_PLUGIN_FACTORIES } from '../../src/plugins/builtin/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const personasDir = path.resolve(here, '../../personas');
const workflowsDir = path.resolve(here, '../../workflows');

interface Shipped {
  file: string;
  id: string;
  name: string;
  promptFile?: string;
  systemPrompt?: string;
  nativePlugins?: string[];
  allowedSubagents?: string[];
  workflows?: Array<{ workflowId: string }>;
}

const personas: Shipped[] = fs
  .readdirSync(personasDir)
  .filter((f) => f.endsWith('.json'))
  .map((file) => ({
    file,
    ...(JSON.parse(fs.readFileSync(path.join(personasDir, file), 'utf8')) as Omit<Shipped, 'file'>),
  }));

const pluginNames = new Set(BUILTIN_PLUGIN_FACTORIES.map((factory) => factory().name));
const workflowIds = new Set(
  fs
    .readdirSync(workflowsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.basename(f, '.json')),
);

describe('shipped personas', () => {
  test('there is at least one, so an empty directory cannot pass vacuously', () => {
    expect(personas.length).toBeGreaterThan(0);
  });

  test.each(personas.map((p) => [p.file, p] as const))(
    '%s declares an id matching its filename',
    (file, persona) => {
      // PersonaService.getPersona resolves personas/<id>.json — a mismatch
      // makes the persona unloadable by id even though it lists fine.
      expect(persona.id).toBe(path.basename(file, '.json'));
    },
  );

  test.each(personas.map((p) => [p.file, p] as const))(
    '%s resolves a non-empty system prompt',
    (_file, persona) => {
      if (persona.systemPrompt) {
        expect(persona.systemPrompt.trim().length).toBeGreaterThan(0);
        return;
      }
      expect(persona.promptFile).toBeTruthy();
      const promptPath = path.join(personasDir, persona.promptFile!);
      expect(fs.existsSync(promptPath), `${persona.promptFile} is missing`).toBe(true);
      expect(fs.readFileSync(promptPath, 'utf8').trim().length).toBeGreaterThan(0);
    },
  );

  test.each(personas.map((p) => [p.file, p] as const))(
    '%s only references native plugins that exist',
    (_file, persona) => {
      for (const plugin of persona.nativePlugins ?? []) {
        expect(pluginNames, `unknown native plugin '${plugin}'`).toContain(plugin);
      }
    },
  );

  test.each(personas.map((p) => [p.file, p] as const))(
    '%s only references workflows that ship with core',
    (_file, persona) => {
      for (const { workflowId } of persona.workflows ?? []) {
        expect(workflowIds, `unknown workflow '${workflowId}'`).toContain(workflowId);
      }
    },
  );

  test('persona ids are unique', () => {
    const ids = personas.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('the orchestrator only delegates to personas that exist', () => {
    const orchestrator = personas.find((p) => p.id === 'orchestrator');
    if (!orchestrator?.promptFile) return;
    const prompt = fs.readFileSync(path.join(personasDir, orchestrator.promptFile), 'utf8');
    // Its prompt names its subagents in a markdown table as `id`; every one
    // has to be a real persona or the delegation advice is a dead end.
    const referenced = [...prompt.matchAll(/^\| `([a-z0-9-]+)`[^|]*\|/gm)].map((m) => m[1]);
    expect(referenced.length).toBeGreaterThan(0);
    for (const id of referenced) {
      expect(personas.map((p) => p.id)).toContain(id);
    }
    expect(orchestrator.allowedSubagents?.sort()).toEqual(referenced.sort());
  });

  test('the orchestrator knows it can hand work to Codex and Claude Code', () => {
    // Its tools always included them; a prompt whose method never named them
    // meant it never used them, even when the user asked for a Codex session.
    const orchestrator = personas.find((p) => p.id === 'orchestrator');
    if (!orchestrator?.promptFile) return;
    const prompt = fs.readFileSync(path.join(personasDir, orchestrator.promptFile), 'utf8');
    for (const name of ['run_coding_agent', 'list_coding_models', '`directory`', '`access`']) expect(prompt).toContain(name);
    expect(orchestrator.nativePlugins).toContain('subagents');
  });

  test('non-coding personas cannot edit code or run commands', () => {
    // The planner and researcher WRITE their deliverables (a plan, a report)
    // and keep notes; none of the three may edit existing files, rewrite
    // symbols or run a shell. The reviewer delivers through `finalize` and
    // the review workflow's auto-saved report, so it writes nothing at all.
    const forbidden: Record<string, Set<string>> = {
      planner: new Set(['fs_edit', 'replace_symbol', 'shell_exec']),
      researcher: new Set(['fs_edit', 'replace_symbol', 'shell_exec']),
      reviewer: new Set(['fs_write', 'fs_edit', 'replace_symbol', 'shell_exec']),
    };
    for (const [id, banned] of Object.entries(forbidden)) {
      const persona = personas.find((p) => p.id === id) as typeof personas[number] & {
        allowedNativeTools?: string[];
      };
      expect(persona.allowedNativeTools?.length, id).toBeGreaterThan(0);
      expect(persona.allowedNativeTools?.filter((name) => banned.has(name)), id).toEqual([]);
    }
  });

  test('a persona that carries the knowledge base is told, in its own prompt, to query it', () => {
    // Coder++ had the plugin and every kb_* tool, and never queried the base
    // once: its 28k-character prompt is an explicit procedure — a flowchart,
    // a rules table, a mandatory checklist — and none of it named the base,
    // while the protocol appended after it is generic. A model follows the
    // procedure. The lookup has to be a step of the persona's own method.
    for (const persona of personas as Array<typeof personas[number] & { nativePlugins?: string[] }>) {
      if (!persona.nativePlugins?.includes('knowledge-base') || !persona.promptFile) continue;
      const prompt = fs.readFileSync(path.join(personasDir, persona.promptFile), 'utf8');
      expect(prompt, `${persona.id} carries the knowledge base but its prompt never says to kb_query`).toContain('kb_query');
      expect(prompt, `${persona.id} carries the knowledge base but its prompt never says to kb_add`).toContain('kb_add');
    }
  });

  test('the ad-hoc workflow runner reads the knowledge base and cannot write to it', () => {
    // It validates every ad-hoc definition, and re-read the harness sources on
    // each pass for want of the base: 38 runs, 91 minutes, in one week.
    const runner = personas.find((p) => p.id === 'adhoc-workflow-runner') as typeof personas[number] & {
      allowedNativeTools?: string[];
    };
    expect(runner.nativePlugins).toContain('knowledge-base');
    expect(runner.allowedNativeTools).toEqual(expect.arrayContaining(['kb_query', 'kb_get', 'kb_topics']));
    const knowledge = BUILTIN_PLUGIN_FACTORIES.map((factory) => factory()).find((p) => p.name === 'knowledge-base')!;
    const writes = new Set([...knowledge.abilities['knowledge:write'], ...knowledge.abilities['knowledge:curate']]);
    expect(writes).toContain('kb_add');
    expect(runner.allowedNativeTools!.filter((name) => writes.has(name))).toEqual([]);
  });

  test('a persona names the knowledge base in one step, and the shared protocol says the rest', () => {
    // The protocol rides every system prompt. Coder++ restated it ten times
    // (a rules table, a checklist, a postmortem rule...), in wording that drifted
    // from it: "kb_query each library" produced 20-entry answers per library.
    for (const persona of personas as Array<typeof personas[number] & { nativePlugins?: string[] }>) {
      if (!persona.nativePlugins?.includes('knowledge-base') || !persona.promptFile) continue;
      if (persona.id === 'knowledge-base-consultant') continue; // the knowledge base is its whole job
      const prompt = fs.readFileSync(path.join(personasDir, persona.promptFile), 'utf8');
      expect(prompt.split('kb_query').length - 1, `${persona.id} restates the knowledge-base protocol`).toBe(1);
    }
  });

  test('no shipped prompt teaches the old knowledge-base query shape', () => {
    // `subtype` left the agent-facing tools; a query is one or two questions,
    // not one per library, tool or topic path. knowledge-consolidator is its
    // own stream's (it curates by path).
    const texts = [
      ...personas.filter((p) => p.promptFile).map((p) => [p.id, fs.readFileSync(path.join(personasDir, p.promptFile!), 'utf8')]),
      ...fs.readdirSync(workflowsDir)
        .filter((f) => f.endsWith('.json') && f !== 'knowledge-consolidator.json')
        .map((f) => [f, fs.readFileSync(path.join(workflowsDir, f), 'utf8')]),
    ];
    for (const [name, text] of texts) {
      expect(text, name).not.toMatch(/subtype|kb_query (each|every)|kb_query` on topics/i);
    }
  });

  test('no shipped persona names the retired task list or a built-in planner, and none loads its plugin', () => {
    // The TODO tools replaced them. An installed copy keeps its old prompt
    // (installs never overwrite); the shipped ones must not teach it.
    for (const persona of personas as Array<typeof personas[number] & { nativePlugins?: string[] }>) {
      expect(persona.nativePlugins ?? [], persona.id).not.toContain('task-list');
      if (!persona.promptFile) continue;
      const prompt = fs.readFileSync(path.join(personasDir, persona.promptFile), 'utf8');
      expect(prompt, persona.id).not.toMatch(/\btask_(?:list|add|set_status|note|move)\b|\bTodoWrite\b|\bupdate_plan\b/);
    }
    const orchestrator = personas.find((p) => p.id === 'orchestrator') as typeof personas[number] & { nativePlugins?: string[] };
    expect(orchestrator.nativePlugins).toContain('todo');
    const prompt = fs.readFileSync(path.join(personasDir, 'orchestrator.txt'), 'utf8');
    for (const tool of ['todo_add', 'todo_update', 'todo_list']) expect(prompt).toContain(tool);
  });

  test('a persona’s prompt only names tools it can actually call', () => {
    // A live run showed the researcher told to `fs_write` its report while its
    // allow-list had no such tool — it delegated the write to a coder. Every
    // tool a prompt names in backticks must be reachable: allowed natively,
    // one of its workflows' `run_*` tools, or a subagent built-in.
    // The TODO tools are attached to every persona, whatever its allow-list.
    const builtin = new Set(['finalize', 'give_up', 'list_subagents', 'run_subagent', 'todo_list', 'todo_add', 'todo_update']);
    const prefixes = /`((?:fs_|git_|kb_|notes_|task_|todo_|web_|fetch_|shell_|run_|show_|list_|find_|referencing_|symbol_|browse)[a-z_]+)`/g;
    for (const persona of personas as Array<typeof personas[number] & {
      allowedNativeTools?: string[];
      workflows?: Array<{ workflowId: string }>;
    }>) {
      if (!persona.allowedNativeTools || !persona.promptFile) continue; // no allow-list: every plugin tool is reachable
      const prompt = fs.readFileSync(path.join(personasDir, persona.promptFile), 'utf8');
      const reachable = new Set([
        ...persona.allowedNativeTools,
        ...(persona.workflows ?? []).map((w) => `run_${w.workflowId.replace(/[^a-zA-Z0-9_]+/g, '_')}`),
        ...builtin,
      ]);
      const named = [...new Set([...prompt.matchAll(prefixes)].map((m) => m[1]))];
      expect(named.filter((name) => !reachable.has(name)), `${persona.id} names tools it cannot call`).toEqual([]);
    }
  });
});
