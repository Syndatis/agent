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

  test('read-only personas do not allow mutation-capable native tools', () => {
    const forbidden = new Set(['fs_write', 'fs_edit', 'replace_symbol', 'shell_exec']);
    for (const id of ['planner', 'researcher', 'reviewer']) {
      const persona = personas.find((p) => p.id === id) as typeof personas[number] & {
        allowedNativeTools?: string[];
      };
      expect(persona.allowedNativeTools?.length, id).toBeGreaterThan(0);
      expect(persona.allowedNativeTools?.filter((name) => forbidden.has(name)), id).toEqual([]);
    }
  });
});
