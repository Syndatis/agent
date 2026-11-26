import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { projectDirectories } from '../../src/lib/project-directories.js';

const made: string[] = [];
const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
afterEach(() => {
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** `<outer>/.git` and `<outer>/fence/project/sub`: a checkout above a folder that is not one. */
function nested(): { outer: string; fence: string; project: string; sub: string } {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'project-dirs-'));
  made.push(outer);
  fs.mkdirSync(path.join(outer, '.git'));
  const fence = path.join(outer, 'fence');
  const project = path.join(fence, 'project');
  const sub = path.join(project, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  return { outer, fence, project, sub };
}

describe('projectDirectories', () => {
  test('walks up to the checkout root', () => {
    const { outer, fence, project, sub } = nested();
    expect(projectDirectories(sub)).toEqual([outer, fence, project, sub]);
  });

  test('does not climb into a directory named in GIT_CEILING_DIRECTORIES', () => {
    const { fence, sub } = nested();
    process.env.GIT_CEILING_DIRECTORIES = ['/nonexistent-ceiling', fence].join(path.delimiter);
    expect(projectDirectories(sub)).toEqual([sub]);
  });

  test('a checkout below the ceiling is still found', () => {
    const { fence, project, sub } = nested();
    fs.mkdirSync(path.join(project, '.git'));
    process.env.GIT_CEILING_DIRECTORIES = fence;
    expect(projectDirectories(sub)).toEqual([project, sub]);
  });
});
