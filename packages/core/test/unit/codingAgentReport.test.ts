/**
 * A coding agent's report is saved where the CALLER can read it, and a long
 * one comes back as its start plus that path. Returned whole, a 150 KB Codex
 * report overflowed the tool-result budget and the chat spent its next turns
 * trying to page the spill (session sess_1000000000000_00000000).
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';

let callerDir: string;
beforeEach(async () => { callerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coding-report-')); });
afterEach(async () => { await fs.rm(callerDir, { recursive: true, force: true }); });

async function delegate(report: string): Promise<Record<string, any>> {
  const host: SubagentHost = { emit: () => {}, runCodingAgent: async () => ({ ok: true, report, sessionId: 'sess_c' }) };
  const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
  const out = await runWithWorkingDirectory(callerDir, () => runWithSubagentHost(host, () =>
    tool.executor({ provider: 'codex', instruction: 'extract it', directory: '/elsewhere/checkout' })));
  return JSON.parse(String(out));
}

test('a long report comes back as its start, with the whole of it saved in the caller\'s directory', async () => {
  const report = Array.from({ length: 4000 }, (_, i) => `- hit ${i}: ${'x'.repeat(30)}`).join('\n');
  const out = await delegate(report);
  expect(out.ok).toBe(true);
  expect(out.savedTo).toMatch(/^\.synagent\/reports\/.+-codex\.md$/);
  expect(await fs.readFile(path.join(callerDir, out.savedTo), 'utf8')).toBe(report);
  expect(out.report.length).toBeLessThanOrEqual(12_000);
  expect(report.startsWith(out.report)).toBe(true);
  expect(out.report.endsWith('\n')).toBe(false); // cut at a line boundary
  expect(out.reportLength).toEqual({ chars: report.length, lines: 4000 });
  expect(out.note).toContain('savedTo');
});

test('a short report comes back whole, and is saved too', async () => {
  const out = await delegate('All good: no new findings.');
  expect(out.report).toBe('All good: no new findings.');
  expect(out.savedTo).toMatch(/-codex\.md$/);
  expect(out.reportLength).toBeUndefined();
});
