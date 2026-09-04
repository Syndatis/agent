import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  ensurePrivateDirectory,
  resolveContainedFilename,
  resolveRegistryFile,
  writePrivateFile,
} from '../../src/services/secure-files.js';

describe('secure file helpers', () => {
  test('registry ids and filenames cannot traverse their directory', () => {
    expect(resolveRegistryFile('/tmp/registry', 'planner')).toBe('/tmp/registry/planner.json');
    expect(() => resolveRegistryFile('/tmp/registry', '../agent-handlers')).toThrow(/Invalid registry id/);
    expect(() => resolveRegistryFile('/tmp/registry', 'nested/workflow')).toThrow(/Invalid registry id/);
    expect(() => resolveContainedFilename('/tmp/prompts', '../../secret')).toThrow(/Nested paths/);
  });

  test('private directories and files use owner-only permissions', async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'secure-files-'));
    const directory = path.join(sandbox, 'private');
    try {
      ensurePrivateDirectory(directory);
      const file = path.join(directory, 'credential.json');
      await writePrivateFile(file, '{"secret":true}');
      if (process.platform !== 'win32') {
        expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await fs.rm(sandbox, { recursive: true, force: true });
    }
  });
});
