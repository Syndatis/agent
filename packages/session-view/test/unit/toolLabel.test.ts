/**
 * What a transcript calls a tool call. A Claude Code or Codex delegate's calls
 * carry no wfDescription, and its transcript read as a column of `Bash`,
 * `Read`, `command_execution`. The argument shapes below are the ones those
 * CLIs' calls arrive in.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, describeToolCall, seedFromSnapshot, type SessionEventLike } from '../../src/index.js';

describe('describeToolCall', () => {
  it("prefers the model's own wfDescription, for any tool", () => {
    expect(describeToolCall('fs_read', { path: 'a.ts', wfDescription: 'Read the transport layer' })).toBe('Read the transport layer');
    expect(describeToolCall('Bash', { command: 'ls', description: 'List files', wfDescription: 'Narrated' })).toBe('Narrated');
  });

  it("uses a Claude Code tool's own description", () => {
    expect(describeToolCall('Bash', { command: 'cat /sys/class/hwmon/hwmon*/temp*_label', description: 'Read the GPU temperatures' }))
      .toBe('Read the GPU temperatures');
    expect(describeToolCall('Agent', { description: 'Map shipped weight-delivery in builder', subagent_type: 'Explore', prompt: '…' }))
      .toBe('Map shipped weight-delivery in builder');
  });

  it('says what a Claude Code call touches when it carries no description', () => {
    expect(describeToolCall('Read', { file_path: '/home/dev/xdna-wt/.claude/c3/findings-v3.md' })).toBe('Read …/c3/findings-v3.md');
    expect(describeToolCall('Edit', { file_path: '/home/dev/xdna-wt/ggml/src/ggml-xdna/kernels/build_blklayer_c.py', old_string: 'a', new_string: 'b' }))
      .toBe('Edit …/kernels/build_blklayer_c.py');
    expect(describeToolCall('Bash', { command: 'pnpm   build\n  --filter core' })).toBe('$ pnpm build --filter core');
    expect(describeToolCall('Grep', { pattern: 'ggml_backend_sched', path: '/home/dev/llama.cpp/ggml/src' })).toBe('Search for "ggml_backend_sched" in …/ggml/src');
    expect(describeToolCall('TaskCreate', { subject: 'Understand v1+v2 coarse code', description: 'long…' })).toBe('New task: Understand v1+v2 coarse code');
    expect(describeToolCall('TaskUpdate', { taskId: '1', status: 'in_progress' })).toBe('Task 1: in_progress');
    expect(describeToolCall('ToolSearch', { query: 'select:kb_query,kb_get', max_results: 10 })).toBe('Look up tools: kb_query,kb_get');
  });

  it("names the knowledge bridge's calls by what they ask or record", () => {
    expect(describeToolCall('mcp__syndatis_knowledge__kb_query', { question: 'XDNA2 NoC bandwidth streaming ceiling', limit: 12 }))
      .toBe('Ask the knowledge base: XDNA2 NoC bandwidth streaming ceiling');
    expect(describeToolCall('mcp__syndatis_knowledge__activity_log', { summary: 'C3 v3 built and audited', outcome: 'done' }))
      .toBe('Log: C3 v3 built and audited');
    expect(describeToolCall('mcp__playwright__browser_click', { ref: 'e1' })).toBe('browser_click');
  });

  it("reads Codex's command lines, MCP calls and file changes", () => {
    expect(describeToolCall('command_execution', `/bin/bash -lc "rg -n 'DevLab|strix-llama' /home/u/.codex/memories/MEMORY.md"`))
      .toBe(`$ rg -n 'DevLab|strix-llama' /home/u/.codex/memories/MEMORY.md`);
    expect(describeToolCall('command_execution', `/bin/bash -lc "echo \\"quoted\\""`)).toBe('$ echo "quoted"');
    expect(describeToolCall('mcp_tool_call', { server: 'syndatis_knowledge', tool: 'kb_query', arguments: { question: 'strix-llama conventions' } }))
      .toBe('Ask the knowledge base: strix-llama conventions');
    expect(describeToolCall('file_change', { changes: [{ path: '/r/src/a.cpp', kind: 'update' }, { path: '/r/src/b.h', kind: 'add' }] }))
      .toBe('Edit …/src/a.cpp, …/src/b.h');
  });

  it('clips a long line, and leaves an unknown call to its name', () => {
    expect(describeToolCall('Bash', { command: `echo ${'x'.repeat(300)}` })!.length).toBe(102);
    expect(describeToolCall('run_review_flow', { file: 'a.c' })).toBeUndefined();
    expect(describeToolCall('Read', {})).toBeUndefined();
    expect(describeToolCall('anything', 'a string')).toBeUndefined();
    expect(describeToolCall(undefined, undefined)).toBeUndefined();
  });
});

describe("a subagent's box", () => {
  const replay = (events: SessionEventLike[]) =>
    events.reduce(applyEvent, seedFromSnapshot({ id: 's', type: 'chat', status: 'idle' }));

  it('is titled by what the delegation is for, then who runs it', () => {
    const state = replay([
      { type: 'subagent_started', data: { runId: 'sess_a', personaId: 'codex', personaName: 'Codex · high', description: 'Grep .github for runner labels', instruction: 'go' } },
      { type: 'subagent_started', data: { runId: 'r2', personaId: 'researcher', personaName: 'Researcher', instruction: 'go' } },
      { type: 'subagent_started', data: { runId: 'agent-1', personaId: 'Explore', personaName: 'Map the builder', description: 'Map the builder', instruction: 'go' } },
    ]);
    expect(state.groupLabels.codex).toBe('Grep .github for runner labels — Codex · high');
    expect(state.groupLabels.researcher).toBe('Researcher');
    expect(state.groupLabels.Explore).toBe('Map the builder');
  });

  it('keeps its title when later events carry neither', () => {
    const state = replay([
      { type: 'subagent_started', data: { runId: 'r', personaId: 'codex', personaName: 'Codex · high', description: 'Fix the header', instruction: 'go' } },
      { type: 'subagent_tool_call', data: { runId: 'r', personaId: 'codex', id: 't', name: 'command_execution', arguments: 'ls' } },
    ]);
    expect(state.groupLabels.codex).toBe('Fix the header — Codex · high');
  });
});
