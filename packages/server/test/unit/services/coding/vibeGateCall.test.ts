import { checkRules, PREDEFINED_PACKS } from '@syndatis-agent/permissions';
import { describe, expect, it } from 'vitest';

import { vibeGateCall } from '../../../../src/services/coding/vibe-acp-run.js';

const cwd = '/work';
const noShell = PREDEFINED_PACKS.find((pack) => pack.id === 'no-shell')!;
const noWrites = PREDEFINED_PACKS.find((pack) => pack.id === 'no-native-writes')!;

describe('vibeGateCall: a Vibe permission request as the native call the packs judge', () => {
  it('judges bash as shell_exec with its command, so a pack that blocks the shell blocks it', () => {
    const call = vibeGateCall({ name: 'bash', kind: 'execute', rawInput: { command: 'rm -rf build' }, cwd });
    expect(call.name).toBe('shell_exec');
    expect(call.arguments).toMatchObject({ command: 'rm -rf build', vibeTool: 'bash' });
    expect(call.description).toContain("Mistral Vibe's bash tool (execute)");
    expect(checkRules(noShell, call).allowed).toBe(false);
  });

  it('judges write_file as fs_write and edit as fs_edit, with the file as path', () => {
    const write = vibeGateCall({ name: 'write_file', kind: 'edit', rawInput: { file_path: '/work/a.ts', content: 'x' }, cwd });
    const edit = vibeGateCall({ name: 'edit', kind: 'edit', rawInput: { old_string: 'a', new_string: 'b' }, paths: ['/work/b.ts'], cwd });
    expect([write.name, write.arguments.path]).toEqual(['fs_write', '/work/a.ts']);
    expect([edit.name, edit.arguments.path]).toEqual(['fs_edit', '/work/b.ts']);
    expect(checkRules(noWrites, write).allowed).toBe(false);
    expect(checkRules(noWrites, edit).allowed).toBe(false);
  });

  it('judges a sub-agent as run_subagent, which the no-shell pack blocks as delegation', () => {
    const call = vibeGateCall({ name: 'task', kind: 'think', rawInput: { task: 'Explore the repo', agent: 'explore' }, cwd });
    expect([call.name, call.arguments.instruction]).toEqual(['run_subagent', 'Explore the repo']);
    expect(checkRules(noShell, call).allowed).toBe(false);
  });

  it('keeps an unknown tool under its own name', () => {
    expect(vibeGateCall({ name: 'my_mcp_tool', kind: 'other', rawInput: { a: 1 }, cwd }).name).toBe('my_mcp_tool');
  });

  it('shows a long argument cut, while rules and the review get it whole', () => {
    const content = 'x'.repeat(10_000);
    const call = vibeGateCall({ name: 'write_file', kind: 'edit', rawInput: { file_path: '/work/a.ts', content }, cwd });
    expect(call.arguments.content).toBe(content);
    expect(String(call.shown?.content)).toMatch(/… \(10000 characters\)$/);
  });
});
