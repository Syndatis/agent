import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFileStructuredTools,
  FILE_STRUCTURED_READ_ABILITY,
  FILE_STRUCTURED_WRITE_ABILITY,
} from '../../src/agents/file-structured-tools.js';

describe('file-structured tool grammar compatibility', () => {
  let project: string;

  beforeEach(async () => {
    project = await fs.mkdtemp(path.join(os.tmpdir(), 'structured-tools-'));
  });

  afterEach(async () => {
    await fs.rm(project, { recursive: true, force: true });
  });

  it('parses every registered language with the installed tree-sitter runtime', async () => {
    const fixtures = [
      ['sample.ts', 'export function alpha(): number { return 1; }', 'alpha'],
      ['sample.js', 'export function beta() { return 2; }', 'beta'],
      ['sample.py', 'def gamma():\n    return 3\n', 'gamma'],
      ['sample.c', 'int delta(void) { return 4; }', 'delta'],
      ['sample.cpp', 'int epsilon() { return 5; }', 'epsilon'],
      ['Sample.java', 'class Sample { int zeta() { return 6; } }', 'zeta'],
    ] as const;

    const showStructure = createFileStructuredTools(
      project,
      [FILE_STRUCTURED_READ_ABILITY],
    ).find((tool) => tool.name === 'show_structure');
    expect(showStructure?.executor).toBeTypeOf('function');

    for (const [file, source, symbol] of fixtures) {
      await fs.writeFile(path.join(project, file), source);
      const raw = await showStructure!.executor!({ file });
      const result = JSON.parse(String(raw)) as {
        ok: boolean;
        error?: string;
        outline?: string;
      };

      expect(result, `${file}: ${result.error ?? 'parse failed'}`).toMatchObject({ ok: true });
      expect(result.outline, file).toContain(symbol);
    }
  });
});

/**
 * Directory scans skip files whose text cannot contain the name. Measured on
 * llama.cpp: a whole-repository reference scan went from 57 s to 0.4 s with
 * identical results, since parsing was the cost and almost no file mentions
 * any one name. A scan that still runs long returns what it has, flagged.
 */
describe('file-structured directory scans', () => {
  let project: string;
  const tool = (name: string) =>
    createFileStructuredTools(project, [FILE_STRUCTURED_READ_ABILITY]).find((t) => t.name === name)!;

  beforeEach(async () => {
    project = await fs.mkdtemp(path.join(os.tmpdir(), 'structured-scan-'));
    await fs.mkdir(path.join(project, 'src'));
    await fs.writeFile(path.join(project, 'src', 'defines.c'), 'int widget_count(void) { return 3; }\n');
    await fs.writeFile(path.join(project, 'src', 'uses.c'), 'int widget_count(void);\nint total(void) { return widget_count() + widget_count(); }\n');
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(path.join(project, 'src', `other${i}.c`), `int unrelated_${i}(void) { return ${i}; }\n`);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(project, { recursive: true, force: true });
  });

  it('finds references and declarations across the tree', async () => {
    const refs = JSON.parse(String(await tool('referencing_symbols').executor({ symbol: 'widget_count', path: 'src', language: 'c' })));
    expect(refs.ok).toBe(true);
    expect(refs.truncated).toBeUndefined();
    const hits = refs.references.map((r: { file: string; line: number }) => `${path.basename(r.file)}:${r.line}`);
    // Both uses on line 2, and nothing from the files that never mention the name.
    expect(hits.filter((h: string) => h === 'uses.c:2')).toHaveLength(2);
    expect(hits.every((h: string) => h.startsWith('uses.c') || h.startsWith('defines.c'))).toBe(true);

    const decls = JSON.parse(String(await tool('find_symbol').executor({ name: 'widget_count', path: 'src', language: 'c' })));
    expect(decls.matches.map((m: { file: string }) => path.basename(m.file)).sort()).toContain('defines.c');
  });

  it('returns partial results, flagged, once the scan budget is spent', async () => {
    // Every clock read after the first is a minute later: the budget is gone
    // before the first file, so the scan stops at once and says so.
    let calls = 0;
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start + (calls++ === 0 ? 0 : 60_000));
    const out = JSON.parse(String(await tool('referencing_symbols').executor({ symbol: 'widget_count', path: 'src', language: 'c' })));
    expect(out.ok).toBe(true);
    expect(out.truncated).toBe(true);
    expect(out.note).toMatch(/Stopped after 45 s .* partial/);
    expect(out.references).toEqual([]);
  });
});

describe('file-structured tools stay inside the working directory', () => {
  let base: string;
  let project: string;
  const outsideSource = 'export function victim() {\n  return 1;\n}\n';
  const tools = () =>
    createFileStructuredTools(project, [FILE_STRUCTURED_READ_ABILITY, FILE_STRUCTURED_WRITE_ABILITY]);
  const tool = (name: string) => tools().find((t) => t.name === name)!;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'structured-confine-'));
    project = path.join(base, 'root');
    await fs.mkdir(path.join(project, 'nested'), { recursive: true });
    await fs.mkdir(path.join(base, 'outside'));
    await fs.writeFile(path.join(base, 'outside', 'a.ts'), outsideSource);
    await fs.writeFile(path.join(project, 'nested', 'b.ts'), 'export function inner() { return 2; }\n');
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it('refuses to rewrite a file outside it, by relative or absolute path', async () => {
    const replacement = { symbol: 'victim', new_content: 'export function victim() {\n  return 2;\n}' };
    await expect(tool('replace_symbol').executor({ ...replacement, file: '../outside/a.ts' })).rejects.toThrow(/inside the project/);
    await expect(tool('replace_symbol').executor({ ...replacement, file: path.join(base, 'outside', 'a.ts') })).rejects.toThrow(/inside the project/);
    expect(await fs.readFile(path.join(base, 'outside', 'a.ts'), 'utf8')).toBe(outsideSource);
  });

  it('refuses a symlink that leads out of it', async () => {
    await fs.symlink(path.join(base, 'outside'), path.join(project, 'link'));
    await expect(tool('symbol_contents').executor({ symbol: 'victim', file: 'link/a.ts' })).rejects.toThrow(/symlink/);
  });

  it('refuses reads outside it and still reads inside', async () => {
    await expect(tool('show_structure').executor({ file: '../outside/a.ts' })).rejects.toThrow(/inside the project/);
    const inside = JSON.parse(String(await tool('show_structure').executor({ file: 'nested/b.ts' })));
    expect(inside.ok).toBe(true);
  });

  it('reads recursive: "false" as false', async () => {
    const found = JSON.parse(String(await tool('find_symbol').executor({ name: 'inner', path: '.', recursive: 'false' })));
    expect(found.matches).toEqual([]);
  });
});
