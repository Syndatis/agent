import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  ARTIFACT_META_FILE,
  ARTIFACTS_DIR_ENV,
  copyIntoArtifact,
  createArtifact,
  deleteArtifact,
  getArtifact,
  listArtifactFiles,
  readArtifactFile,
  writeArtifactFile,
  type ArtifactHandle,
} from '../../src/services/artifacts.js';
import { FileService } from '../../src/services/FileService.js';

describe('artifacts service', () => {
  let sandbox: string;
  let previousRoot: string | undefined;

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'artifacts-service-')));
    previousRoot = process.env[ARTIFACTS_DIR_ENV];
    process.env[ARTIFACTS_DIR_ENV] = path.join(sandbox, 'artifacts');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousRoot === undefined) delete process.env[ARTIFACTS_DIR_ENV];
    else process.env[ARTIFACTS_DIR_ENV] = previousRoot;
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  const create = async (name = 'Notes'): Promise<ArtifactHandle> => (await createArtifact({ name, scope: 'global' })).handle;

  describe('reading in parts', () => {
    it('keeps non-ASCII text as text, with each part on character boundaries', async () => {
      const handle = await create();
      const text = 'zażółć gęślą jaźń 🙂 '.repeat(40);
      await writeArtifactFile(handle, 'pl.txt', Buffer.from(text, 'utf8'));

      const first = await readArtifactFile(handle, 'pl.txt', { offset: 3, maxBytes: 50 });
      expect(first.encoding).toBe('utf8');
      expect(first.offset).toBeGreaterThanOrEqual(3);

      let joined = '';
      let offset: number | undefined = 0;
      let parts = 0;
      while (offset !== undefined) {
        const part = await readArtifactFile(handle, 'pl.txt', { offset, maxBytes: 37 });
        expect(part.encoding).toBe('utf8');
        expect(part.offset).toBe(offset);
        joined += part.content;
        offset = part.nextOffset;
        parts++;
        expect(parts).toBeLessThan(1000);
      }
      expect(joined).toBe(text);
    });

    it('a part smaller than one character still moves forward', async () => {
      const handle = await create();
      await writeArtifactFile(handle, 'e.txt', Buffer.from('🙂🙂', 'utf8'));
      const part = await readArtifactFile(handle, 'e.txt', { offset: 0, maxBytes: 1 });
      expect(part).toMatchObject({ encoding: 'utf8', content: '🙂', length: 4, nextOffset: 4 });
    });

    it('answers base64 for bytes that are not UTF-8 text', async () => {
      const handle = await create();
      await writeArtifactFile(handle, 'nul.bin', Buffer.from([0x41, 0x00, 0x42]));
      await writeArtifactFile(handle, 'latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x21]));
      expect((await readArtifactFile(handle, 'nul.bin')).encoding).toBe('base64');
      const latin = await readArtifactFile(handle, 'latin1.txt');
      expect(latin.encoding).toBe('base64');
      expect(Buffer.from(latin.content, 'base64')).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x21]));
    });
  });

  describe('a damaged artifact.json', () => {
    it('names the file when the artifact is created again, and can be deleted', async () => {
      const handle = await create('Dashboard');
      await fs.writeFile(path.join(handle.dir, ARTIFACT_META_FILE), '{ "name": "Dashb');
      expect(await getArtifact(handle.meta.id)).toBeNull();
      await expect(createArtifact({ name: 'Dashboard', scope: 'global' })).rejects.toThrow(/damaged artifact\.json \(.*artifact\.json\)/);
      expect(await deleteArtifact(handle.meta.id)).toBe(true);
      expect(await deleteArtifact(handle.meta.id)).toBe(false);
      const again = await createArtifact({ name: 'Dashboard', scope: 'global' });
      expect(again.created).toBe(true);
    });
  });

  it('leaves the temp files of writes in progress out of a listing', async () => {
    const handle = await create();
    await writeArtifactFile(handle, 'a.txt', Buffer.from('a'));
    await fs.writeFile(path.join(handle.files, '.a.txt.123.0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0.tmp'), 'half');
    expect((await listArtifactFiles(handle)).files.map((f) => f.path)).toEqual(['a.txt']);
  });

  describe('copying a source in', () => {
    it('refuses a source in the private settings folder, or one holding it', async () => {
      const privateDir = path.join(sandbox, 'home', '.synagent');
      await fs.mkdir(path.join(privateDir, 'connections'), { recursive: true });
      await fs.writeFile(path.join(privateDir, 'connections', 'c.json'), '{"apiKey":"k"}');
      vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(privateDir);
      const handle = await create();

      await expect(copyIntoArtifact(handle, 'c.json', path.join(privateDir, 'connections', 'c.json'))).rejects.toThrow(/private settings folder/);
      await expect(copyIntoArtifact(handle, 'home', path.join(sandbox, 'home'))).rejects.toThrow(/holds the private settings folder/);

      // A chat working inside that folder may copy from its own directory.
      const dashboard = path.join(privateDir, 'dashboard');
      await fs.mkdir(dashboard);
      await fs.writeFile(path.join(dashboard, 'report.md'), '# ok');
      await runWithWorkingDirectory(dashboard, async () => {
        await expect(copyIntoArtifact(handle, 'report.md', path.join(dashboard, 'report.md'))).resolves.toMatchObject({ folder: false });
        await expect(copyIntoArtifact(handle, 'c.json', path.join(privateDir, 'connections', 'c.json'))).rejects.toThrow(/private settings folder/);
      });
    });
  });
});
