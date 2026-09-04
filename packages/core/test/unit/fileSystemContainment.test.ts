import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index.js';

describe('file-system plugin containment', () => {
  let sandbox: string;
  let project: string;
  let outside: string;

  beforeEach(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-plugin-root-'));
    project = path.join(sandbox, 'project');
    outside = path.join(sandbox, 'outside.txt');
    await fs.mkdir(project);
    await fs.writeFile(outside, 'secret');
  });

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  test('read and write refuse paths outside the effective working directory', async () => {
    const plugin = createFileSystemPlugin();
    const read = plugin.tools.find((tool) => tool.name === 'fs_read')!;
    const write = plugin.tools.find((tool) => tool.name === 'fs_write')!;
    await runWithWorkingDirectory(project, async () => {
      expect(JSON.parse(String(await read.executor!({ path: outside }))).ok).toBe(false);
      expect(JSON.parse(String(await write.executor!({ path: '../escaped.txt', content: 'bad' }))).ok)
        .toBe(false);
    });
    await expect(fs.access(path.join(sandbox, 'escaped.txt'))).rejects.toThrow();
  });

  test('symlinks cannot escape the effective working directory', async () => {
    await fs.symlink(outside, path.join(project, 'escape.txt'));
    const read = createFileSystemPlugin().tools.find((tool) => tool.name === 'fs_read')!;
    await runWithWorkingDirectory(project, async () => {
      const result = JSON.parse(String(await read.executor!({ path: 'escape.txt' })));
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/symlink|outside/i);
    });
  });
});
