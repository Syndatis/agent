import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createFileStructuredTools,
  FILE_STRUCTURED_READ_ABILITY,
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
