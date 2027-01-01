import { describe, expect, it } from 'vitest';

import { BUILTIN_PLUGIN_FACTORIES } from '../../src/plugins/builtin/index.js';
import { allowedInReadOnlyRun, READ_ONLY_RUN_KEEPS, readOnlyRunTools } from '../../src/plugins/builtin/read-only.js';

/**
 * Builtin tools a read-only run must not get: each writes files, runs something, sets a rule or skill
 * that rides later prompts, or delegates.
 * fs_cwd too: read-only runs share one folder and read in parallel, which a move would race.
 */
const DENIED_IN_READ_ONLY_RUNS = new Set([
  'fs_write', 'fs_edit', 'replace_symbol', 'shell_exec', 'fs_cwd',
  'notes_append', 'notes_set_section',
  'deliverable_publish', 'artifact_create', 'artifact_write', 'disk_reclaim',
  'global_rule_set', 'project_rule_set',
  'guideline_add', 'skill_add', 'skill_update',
  'run_subagent', 'run_subagents', 'run_coding_agent', 'run_adhoc_workflow',
  'hardware_queue',
  'session_send_message', 'job_create', 'job_update',
  'mesh_knowledge_fetch', 'mesh_run', 'mesh_job',
]);

const tools = BUILTIN_PLUGIN_FACTORIES.flatMap((factory) => factory().tools);

describe('read-only runs and the builtin plugins', () => {
  it('every builtin tool is either kept in a read-only run or named as denied there', () => {
    const unclassified = tools.filter((t) => !allowedInReadOnlyRun(t) && !DENIED_IN_READ_ONLY_RUNS.has(t.name)).map((t) => t.name);
    expect(unclassified).toEqual([]);
    const both = tools.filter((t) => allowedInReadOnlyRun(t) && DENIED_IN_READ_ONLY_RUNS.has(t.name)).map((t) => t.name);
    expect(both).toEqual([]);
  });

  it('no tool is both marked readOnly and listed as a kept writer', () => {
    expect(tools.filter((t) => t.readOnly && READ_ONLY_RUN_KEEPS.has(t.name)).map((t) => t.name)).toEqual([]);
  });

  it('the tools of every *:read ability change nothing', () => {
    for (const plugin of BUILTIN_PLUGIN_FACTORIES.map((factory) => factory())) {
      for (const [ability, names] of Object.entries(plugin.abilities)) {
        if (!/:read$|^disk:survey$/.test(ability)) continue;
        for (const name of names) {
          const tool = plugin.tools.find((t) => t.name === name);
          expect(tool && allowedInReadOnlyRun(tool), `${ability} → ${name}`).toBe(true);
        }
      }
    }
  });

  it('readOnlyRunTools drops the writers', () => {
    const kept = readOnlyRunTools(tools).map((t) => t.name);
    for (const name of DENIED_IN_READ_ONLY_RUNS) expect(kept).not.toContain(name);
    for (const name of ['fs_read', 'notes_read', 'deliverable_list', 'artifact_read', 'kb_query', 'kb_add', 'todo_update', 'skill_use']) {
      expect(kept).toContain(name);
    }
  });
});
