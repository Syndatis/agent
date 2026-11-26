import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runWithSessionContext } from '../../src/lib/session-context.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  createDeliverablesPlugin,
  createDeliverablesTools,
  deliverableListTool,
  deliverablePublishTool,
} from '../../src/plugins/builtin/deliverables/index.js';
import { DELIVERABLES_DIR, setDeliverableLinkProvider } from '../../src/services/deliverables.js';

type Json = Record<string, any>;

describe('deliverables plugin', () => {
  let wd: string;
  let folder: string;
  const linked: Array<[string, string]> = [];

  beforeEach(async () => {
    wd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'deliverables-plugin-')));
    folder = path.join(wd, DELIVERABLES_DIR);
    linked.length = 0;
    setDeliverableLinkProvider({
      async link(sessionId, absolutePath) {
        linked.push([sessionId, absolutePath]);
        const rel = path.relative(folder, absolutePath);
        if (rel.startsWith('..')) return null;
        return { sessionId, url: `http://srv/api/deliverables/${sessionId}/tok/${rel.split(path.sep).join('/')}` };
      },
    });
  });

  afterEach(async () => {
    setDeliverableLinkProvider(undefined);
    await fs.rm(wd, { recursive: true, force: true });
  });

  const call = (tool: typeof deliverablePublishTool, params: Json, sessionId: string | null = 'chat-1'): Promise<Json> =>
    runWithWorkingDirectory(wd, () =>
      runWithSessionContext(sessionId ? { sessionId, kind: 'chat' } : null, async () => JSON.parse(await tool.executor(params) as string)),
    );

  it('writes content into the deliverables folder and returns its link', async () => {
    const res = await call(deliverablePublishTool, { name: 'reports/perf.html', content: '<h1>ok</h1>' });
    expect(res.ok).toBe(true);
    expect(res.path).toBe(path.join(folder, 'reports', 'perf.html'));
    expect(res.name).toBe('reports/perf.html');
    expect(res.size).toBe(11);
    expect(res.url).toBe('http://srv/api/deliverables/chat-1/tok/reports/perf.html');
    expect(res.folderUrl).toBe('http://srv/api/deliverables/chat-1/tok/');
    expect(await fs.readFile(res.path, 'utf8')).toBe('<h1>ok</h1>');
  });

  it('writes binary content from base64', async () => {
    const res = await call(deliverablePublishTool, { name: 'x.pdf', content: Buffer.from('%PDF-1.7\x00\xff').toString('base64'), encoding: 'base64' });
    expect(res.ok).toBe(true);
    expect(await fs.readFile(res.path)).toEqual(Buffer.from('%PDF-1.7\x00\xff'));
  });

  it('copies an existing file, and links a file already in the folder in place', async () => {
    await fs.writeFile(path.join(wd, 'out.pdf'), 'pdf');
    const copied = await call(deliverablePublishTool, { source: 'out.pdf' });
    expect(copied.ok).toBe(true);
    expect(copied.path).toBe(path.join(folder, 'out.pdf'));
    const inPlace = await call(deliverablePublishTool, { source: path.join(DELIVERABLES_DIR, 'out.pdf') });
    expect(inPlace.path).toBe(copied.path);
    expect(inPlace.url).toBe(copied.url);
  });

  it('copies a folder with its assets and links its index.html', async () => {
    await fs.mkdir(path.join(wd, 'site', 'img'), { recursive: true });
    await fs.writeFile(path.join(wd, 'site', 'index.html'), '<img src="img/a.png">');
    await fs.writeFile(path.join(wd, 'site', 'img', 'a.png'), 'png');
    const res = await call(deliverablePublishTool, { source: 'site', name: 'bench' });
    expect(res.ok).toBe(true);
    expect(res.name).toBe('bench/index.html');
    expect(res.url).toBe('http://srv/api/deliverables/chat-1/tok/bench/index.html');
    expect(await fs.readFile(path.join(folder, 'bench', 'img', 'a.png'), 'utf8')).toBe('png');
  });

  it('refuses names that leave the folder, absolute names, and ambiguous calls', async () => {
    expect((await call(deliverablePublishTool, { name: '../escape.html', content: 'x' })).error).toMatch(/leaves the deliverables folder/);
    expect((await call(deliverablePublishTool, { name: '/etc/x.html', content: 'x' })).error).toMatch(/not an absolute path/);
    expect((await call(deliverablePublishTool, { content: 'x' })).error).toMatch(/`name` is required/);
    expect((await call(deliverablePublishTool, { name: 'a', content: 'x', source: 'b' })).error).toMatch(/either/);
    expect((await call(deliverablePublishTool, { source: 'missing.pdf' })).error).toMatch(/does not exist/);
    await expect(fs.stat(path.join(wd, '.synagent', 'escape.html'))).rejects.toThrow();
  });

  it('refuses to copy a folder that holds the deliverables folder', async () => {
    await call(deliverablePublishTool, { name: 'a.md', content: '# a' });
    expect((await call(deliverablePublishTool, { source: '.' })).error).toMatch(/holding the deliverables folder/);
  });

  it('refuses symlink destinations for writes and copies without touching their targets', async () => {
    await fs.mkdir(folder, { recursive: true });
    const outside = path.join(wd, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep.md'), 'original');
    await fs.symlink(outside, path.join(folder, 'linked-dir'));
    await fs.symlink(path.join(outside, 'keep.md'), path.join(folder, 'linked.md'));
    await fs.writeFile(path.join(wd, 'source.md'), 'new');
    for (const name of ['linked-dir/keep.md', 'linked.md']) {
      expect((await call(deliverablePublishTool, { name, content: 'new' })).ok).toBe(false);
      expect((await call(deliverablePublishTool, { name, source: 'source.md' })).ok).toBe(false);
    }
    expect(await fs.readFile(path.join(outside, 'keep.md'), 'utf8')).toBe('original');
  });

  it.each(['.synagent', DELIVERABLES_DIR])('refuses a symlink in the root path: %s', async (relative) => {
    const outside = path.join(wd, 'outside');
    await fs.mkdir(outside);
    const link = path.join(wd, relative);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(outside, link);
    expect((await call(deliverablePublishTool, { name: 'escape.md', content: 'new' })).ok).toBe(false);
    expect((await call(deliverableListTool, {})).ok).toBe(false);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('copies only from inside the working directory, and never through a symlink', async () => {
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'deliverables-outside-')));
    try {
      await fs.writeFile(path.join(outside, 'secret.txt'), 'private');
      expect((await call(deliverablePublishTool, { source: path.join(outside, 'secret.txt') })).error).toMatch(/inside the working directory/);
      await fs.symlink(path.join(outside, 'secret.txt'), path.join(wd, 'link.txt'));
      expect((await call(deliverablePublishTool, { source: 'link.txt' })).error).toMatch(/inside the working directory|symlink/);
      await fs.symlink(outside, path.join(wd, 'linked-dir'));
      expect((await call(deliverablePublishTool, { source: 'linked-dir/secret.txt' })).error).toMatch(/inside the working directory/);
      await fs.writeFile(path.join(wd, 'inside.md'), 'ok');
      await fs.symlink(path.join(wd, 'inside.md'), path.join(wd, 'inner-link.md'));
      expect((await call(deliverablePublishTool, { source: 'inner-link.md' })).error).toMatch(/symlink/);
      await expect(fs.stat(folder)).rejects.toThrow();
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses symlinks within copied source folders', async () => {
    await fs.mkdir(path.join(wd, 'site'));
    await fs.writeFile(path.join(wd, 'private.txt'), 'private');
    await fs.symlink(path.join(wd, 'private.txt'), path.join(wd, 'site', 'index.html'));
    expect((await call(deliverablePublishTool, { source: 'site' })).ok).toBe(false);
    await expect(fs.lstat(path.join(folder, 'site', 'index.html'))).rejects.toThrow();
  });

  it('replaces content without modifying a hard-linked original', async () => {
    await fs.mkdir(folder, { recursive: true });
    const original = path.join(wd, 'original.md');
    await fs.writeFile(original, 'keep');
    await fs.link(original, path.join(folder, 'report.md'));
    expect((await call(deliverablePublishTool, { name: 'report.md', content: 'new' })).ok).toBe(true);
    expect(await fs.readFile(original, 'utf8')).toBe('keep');
    expect(await fs.readFile(path.join(folder, 'report.md'), 'utf8')).toBe('new');
  });

  it('without a session or a server, writes the file and says why there is no link', async () => {
    const res = await call(deliverablePublishTool, { name: 'a.md', content: '# a' }, null);
    expect(res.ok).toBe(true);
    expect(res.url).toBeNull();
    expect(res.note).toMatch(/No link/);
    setDeliverableLinkProvider(undefined);
    const again = await call(deliverablePublishTool, { name: 'b.md', content: '# b' });
    expect(again.url).toBeNull();
  });

  it('lists what is published, with links', async () => {
    await call(deliverablePublishTool, { name: 'b.md', content: '# b' });
    await call(deliverablePublishTool, { name: 'sub/a.html', content: '<p>a</p>' });
    const res = await call(deliverableListTool, {});
    expect(res.ok).toBe(true);
    expect(res.folder).toBe(folder);
    expect(res.entries.map((e: Json) => e.path)).toEqual(['b.md', 'sub/a.html']);
    expect(res.entries[1].url).toBe('http://srv/api/deliverables/chat-1/tok/sub/a.html');
  });

  it('a read-only tool set has only the list', () => {
    expect(createDeliverablesTools({ write: false }).map((t) => t.name)).toEqual(['deliverable_list']);
    const plugin = createDeliverablesPlugin();
    expect(plugin.abilities['deliverable:write']).toEqual(['deliverable_publish', 'deliverable_list']);
    expect(plugin.abilities['deliverable:read']).toEqual(['deliverable_list']);
  });
});
