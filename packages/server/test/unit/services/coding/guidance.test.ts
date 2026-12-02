import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { codingGuidance } from '../../../../src/services/coding/runner.js';

const dirs: string[] = [];
function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-guidance-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.git'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('codingGuidance: what each CLI is given of AGENTS.md / CLAUDE.md', () => {
  test('Claude Code with project settings gets AGENTS.md only; read-only gets all of them', () => {
    const dir = project({ 'AGENTS.md': '- agents rule\n', 'CLAUDE.md': '- claude rule\n', 'CLAUDE.local.md': '- local rule\n' });
    const write = codingGuidance({ provider: 'claude-code', projectDirectory: dir, access: 'workspace-write' });
    expect(write).toContain('<project-guidance source="AGENTS.md">');
    expect(write).not.toContain('claude rule');
    expect(write).not.toContain('local rule');
    const readOnly = codingGuidance({ provider: 'claude-code', projectDirectory: dir, access: 'read-only' });
    expect(readOnly).toContain('agents rule');
    expect(readOnly).toContain('claude rule');
    expect(readOnly).toContain('local rule');
  });

  test('Codex gets CLAUDE.md only', () => {
    const dir = project({ 'AGENTS.md': '- agents rule\n', 'CLAUDE.md': '- claude rule\n' });
    const text = codingGuidance({ provider: 'codex', projectDirectory: dir, access: 'workspace-write' });
    expect(text).toContain('<project-guidance source="CLAUDE.md">');
    expect(text).not.toContain('agents rule');
  });

  test('Antigravity and Mistral Agents get every file, whatever the access', () => {
    const dir = project({ 'AGENTS.md': '- agents rule\n', 'CLAUDE.md': '- claude rule\n', 'CLAUDE.local.md': '- local rule\n' });
    for (const provider of ['antigravity', 'mistral-agents'] as const) {
      for (const access of ['workspace-write', 'read-only'] as const) {
        const text = codingGuidance({ provider, projectDirectory: dir, access });
        expect(text, `${provider} ${access}`).toContain('agents rule');
        expect(text, `${provider} ${access}`).toContain('claude rule');
        expect(text, `${provider} ${access}`).toContain('local rule');
      }
    }
  });

  test('a file the CLI already loads through an import or a copy is not given again', () => {
    const imported = project({ 'AGENTS.md': '- agents rule\n', 'CLAUDE.md': '@AGENTS.md\n' });
    expect(codingGuidance({ provider: 'claude-code', projectDirectory: imported, access: 'workspace-write' })).toBe('');
    expect(codingGuidance({ provider: 'codex', projectDirectory: imported, access: 'read-only' })).toBe('');
    const copy = project({ 'AGENTS.md': '- same\n', 'CLAUDE.md': '- same\n' });
    expect(codingGuidance({ provider: 'codex', projectDirectory: copy })).toBe('');
  });

  test('no folder or no files means nothing added', () => {
    expect(codingGuidance({ provider: 'codex', projectDirectory: '' })).toBe('');
    expect(codingGuidance({ provider: 'claude-code', projectDirectory: project({}) })).toBe('');
  });
});
