/**
 * lint: reading problems out of a linter's JSON output.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLintTool } from '../../src/tools/LintTool.js';

const tool = createLintTool();

async function run(args: Record<string, unknown>): Promise<any> {
  return JSON.parse((await tool.executor(args)) as string);
}

describe.runIf(process.platform !== 'win32')('lint', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harness-lint-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A lint "command" that prints the given output and exits with `code`. */
  function linterPrinting(output: string, code: number): string {
    writeFileSync(join(dir, 'out.txt'), output);
    return `cat out.txt; exit ${code}`;
  }

  it('reads ESLint JSON: problems sit under each file\'s messages', async () => {
    const eslint = [
      { filePath: '/p/a.js', messages: [{ ruleId: 'no-undef', severity: 2, line: 3, column: 1, message: 'x is not defined' }] },
      { filePath: '/p/b.js', messages: [{ ruleId: 'no-console', severity: 1, line: 7, column: 5, message: 'Unexpected console statement' }] },
    ];

    const res = await run({ command: linterPrinting(JSON.stringify(eslint), 1), directory: dir });

    expect(res.success).toBe(false);
    expect(res.errors).toEqual([{ file: '/p/a.js', line: 3, column: 1, message: 'x is not defined', code: 'no-undef' }]);
    expect(res.warnings).toEqual([{ file: '/p/b.js', line: 7, column: 5, message: 'Unexpected console statement', code: 'no-console' }]);
  });

  it('reads ruff JSON and skips a banner printed before the JSON', async () => {
    const ruff = [{ code: 'F401', message: '`os` imported but unused', filename: '/p/m.py', location: { row: 1, column: 8 } }];
    const output = `> pkg@1.0.0 lint\n> ruff check --output-format json .\n\n${JSON.stringify(ruff, null, 2)}\n`;

    const res = await run({ command: linterPrinting(output, 1), directory: dir });

    expect(res.errors).toEqual([{ file: '/p/m.py', line: 1, column: 8, message: '`os` imported but unused', code: 'F401' }]);
    expect(res.warnings).toEqual([]);
  });

  it('still reads an object with errors and warnings arrays', async () => {
    const report = { errors: [{ file: 'A.java', line: 2, message: 'bad' }], warnings: [{ file: 'B.java', line: 4, message: 'meh' }] };

    const res = await run({ command: linterPrinting(JSON.stringify(report), 1), directory: dir });

    expect(res.errors).toMatchObject([{ file: 'A.java', line: 2, message: 'bad' }]);
    expect(res.warnings).toMatchObject([{ file: 'B.java', line: 4, message: 'meh' }]);
  });

  it('refuses a format that is not a bare word', async () => {
    const marker = join(dir, 'injected');

    const res = await run({ command: 'eslint .', format: `json; touch ${marker}`, directory: dir });

    expect(res.error).toMatch(/Invalid format/);
    expect(existsSync(marker)).toBe(false);
  });
});
