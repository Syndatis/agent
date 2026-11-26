import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Tool } from '../../src/classes/LLMExecutor.js';
import { runWithSessionContext } from '../../src/lib/session-context.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  artifactCreateTool,
  artifactDisplayTool,
  artifactListTool,
  artifactReadTool,
  artifactWriteTool,
  createArtifactsPlugin,
  createArtifactsTools,
} from '../../src/plugins/builtin/artifacts/index.js';
import {
  ARTIFACTS_DIR_ENV,
  artifactIdOf,
  createArtifact,
  getArtifact,
  listArtifacts,
  parseArtifactId,
  purgeArtifactScopes,
  setArtifactLinkProvider,
} from '../../src/services/artifacts.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';
import type { WorkspaceScope } from '../../src/services/workspace/types.js';

type Json = Record<string, any>;

const PROJECT: WorkspaceScope = { projectId: 'engine', taskId: 'engine:combat' };

describe('artifacts', () => {
  let sandbox: string;
  let root: string;
  let wd: string;
  let previousRoot: string | undefined;

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'artifacts-plugin-')));
    root = path.join(sandbox, 'artifacts');
    wd = path.join(sandbox, 'work');
    await fs.mkdir(wd);
    previousRoot = process.env[ARTIFACTS_DIR_ENV];
    process.env[ARTIFACTS_DIR_ENV] = root;
    setArtifactLinkProvider({
      link: (meta, relative = '', options = {}) => {
        const query = options.query ? `?${new URLSearchParams(options.query).toString()}` : '';
        return `http://srv/api/artifacts/${encodeURIComponent(meta.id)}/tok/${relative}${options.isDir && relative ? '/' : ''}${query}`;
      },
    });
  });

  afterEach(async () => {
    setArtifactLinkProvider(undefined);
    if (previousRoot === undefined) delete process.env[ARTIFACTS_DIR_ENV];
    else process.env[ARTIFACTS_DIR_ENV] = previousRoot;
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  const call = (tool: Tool, params: Json, scope: WorkspaceScope | null = PROJECT, sessionId: string | null = 'chat-1'): Promise<Json> =>
    runWithWorkingDirectory(wd, () => runWithWorkspaceScope(scope, () =>
      runWithSessionContext(sessionId ? { sessionId, kind: 'chat' } : null, async () => JSON.parse(await tool.executor(params) as string)),
    ));

  describe('ids and places', () => {
    it('an id names its place and parses back', () => {
      for (const place of [
        { scope: 'global' as const, slug: 'status' },
        { scope: 'project' as const, projectId: 'engine', slug: 'status' },
        { scope: 'task' as const, projectId: 'engine', taskId: 'engine:combat', slug: 'status' },
      ]) {
        expect(parseArtifactId(artifactIdOf(place))).toEqual(place);
      }
      expect(artifactIdOf({ scope: 'task', projectId: 'engine', taskId: 'engine:combat', slug: 'x' })).toBe('task:engine:combat:x');
    });

    it.each(['', 'global', 'global:', 'global:..', 'global:.hidden', 'project:engine', 'task:engine:combat', 'nope:x', 'global:a/b', 'project:../x:y', 'task:a:b:c:d'])(
      'refuses the id %j', (id) => {
        expect(parseArtifactId(id)).toBeNull();
      },
    );
  });

  describe('artifact_create', () => {
    it('files an artifact under the session\'s task by default, with its folder and link', async () => {
      const res = await call(artifactCreateTool, { name: 'Bench dashboard', description: 'Runs per commit' });
      expect(res).toMatchObject({
        ok: true, created: true, id: 'task:engine:combat:bench-dashboard', name: 'Bench dashboard', scope: 'task',
        projectId: 'engine', taskId: 'engine:combat', description: 'Runs per commit',
        url: 'http://srv/api/artifacts/task%3Aengine%3Acombat%3Abench-dashboard/tok/',
      });
      expect(res.path).toBe(path.join(root, 'tasks', 'engine', 'combat', 'bench-dashboard', 'files'));
      expect((await fs.stat(res.path)).isDirectory()).toBe(true);
      const meta = JSON.parse(await fs.readFile(path.join(root, 'tasks', 'engine', 'combat', 'bench-dashboard', 'artifact.json'), 'utf8'));
      expect(meta).toMatchObject({ id: res.id, scope: 'task', name: 'Bench dashboard', createdBy: 'chat-1' });
    });

    it('files under the project or globally when asked', async () => {
      const project = await call(artifactCreateTool, { name: 'Status', scope: 'project' });
      expect(project.id).toBe('project:engine:status');
      expect(project.path).toBe(path.join(root, 'projects', 'engine', 'status', 'files'));
      const global = await call(artifactCreateTool, { name: 'Status', scope: 'global' });
      expect(global.id).toBe('global:status');
      expect(global.path).toBe(path.join(root, 'global', 'status', 'files'));
      expect((await call(artifactCreateTool, { name: 'x', scope: 'everywhere' })).error).toMatch(/scope/);
    });

    it('outside any session it files under General / Default', async () => {
      const res = await call(artifactCreateTool, { name: 'Notes' }, null, null);
      expect(res.id).toBe('task:general:default:notes');
    });

    it('a second create of the same name opens the first, applying what changed', async () => {
      const first = await call(artifactCreateTool, { name: 'Bench dashboard' });
      await call(artifactWriteTool, { artifact: first.id, path: 'index.html', content: '<h1>v1</h1>' });
      const again = await call(artifactCreateTool, { name: 'bench   DASHBOARD', description: 'now with notes', entry: 'app.js' }, PROJECT, 'chat-2');
      expect(again).toMatchObject({ ok: true, created: false, id: first.id, name: 'Bench dashboard', description: 'now with notes', entry: 'app.js' });
      expect(again.note).toMatch(/already existed/);
      const handle = await getArtifact(first.id);
      expect(handle!.meta).toMatchObject({ createdBy: 'chat-1', updatedBy: 'chat-2', createdAt: expect.any(String) });
      expect(await fs.readFile(path.join(first.path, 'index.html'), 'utf8')).toBe('<h1>v1</h1>');
    });

    it('refuses a name without letters and an entry that leaves the artifact', async () => {
      expect((await call(artifactCreateTool, { name: '!!!' })).ok).toBe(false);
      expect((await call(artifactCreateTool, { name: 'x', entry: '../up.html' })).error).toMatch(/leaves the artifact/);
    });

    it('concurrent creates agree on one artifact', async () => {
      const results = await Promise.all([1, 2, 3, 4].map(() => call(artifactCreateTool, { name: 'Race' })));
      expect(results.every((r) => r.ok && r.id === 'task:engine:combat:race')).toBe(true);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      const metas = await Promise.all(results.map(async () => (await getArtifact('task:engine:combat:race'))!.meta.createdAt));
      expect(new Set(metas).size).toBe(1);
    });
  });

  describe('artifact_write and artifact_read', () => {
    let id: string;
    let files: string;
    beforeEach(async () => {
      const res = await call(artifactCreateTool, { name: 'Dash' });
      id = res.id;
      files = res.path;
    });

    it('writes, replaces and appends files, and reads them back', async () => {
      const written = await call(artifactWriteTool, { artifact: id, path: 'data/runs.jsonl', content: '{"run":1}\n' });
      expect(written).toMatchObject({ ok: true, artifact: id, path: 'data/runs.jsonl', size: 10, file: path.join(files, 'data', 'runs.jsonl') });
      expect(written.url).toBe(`http://srv/api/artifacts/${encodeURIComponent(id)}/tok/data/runs.jsonl`);
      await call(artifactWriteTool, { artifact: id, path: 'data/runs.jsonl', content: '{"run":2}\n', mode: 'append' });
      const read = await call(artifactReadTool, { artifact: id, path: 'data/runs.jsonl' });
      expect(read).toMatchObject({ ok: true, content: '{"run":1}\n{"run":2}\n', encoding: 'utf8', size: 20, truncated: false });
      await call(artifactWriteTool, { artifact: id, path: 'data/runs.jsonl', content: 'replaced' });
      expect((await call(artifactReadTool, { artifact: id, path: 'data/runs.jsonl' })).content).toBe('replaced');
      expect((await call(artifactReadTool, { artifact: id, path: 'data/runs.jsonl', offset: 3 })).content).toBe('laced');
      // Nothing half-written is left beside the file.
      expect(await fs.readdir(path.join(files, 'data'))).toEqual(['runs.jsonl']);
    });

    it('binary goes in as base64 and comes back as base64', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
      await call(artifactWriteTool, { artifact: id, path: 'chart.png', content: bytes.toString('base64'), encoding: 'base64' });
      expect(await fs.readFile(path.join(files, 'chart.png'))).toEqual(bytes);
      const read = await call(artifactReadTool, { artifact: id, path: 'chart.png' });
      expect(read).toMatchObject({ encoding: 'base64', content: bytes.toString('base64') });
    });

    it('a write records the update on the artifact', async () => {
      const before = (await getArtifact(id))!.meta.updatedAt;
      await new Promise((r) => setTimeout(r, 5));
      await call(artifactWriteTool, { artifact: id, path: 'a.md', content: '# a' }, PROJECT, 'chat-9');
      const after = (await getArtifact(id))!.meta;
      expect(after.updatedAt > before).toBe(true);
      expect(after.updatedBy).toBe('chat-9');
    });

    it('a file named like the metadata lands among the files, not over the record', async () => {
      await call(artifactWriteTool, { artifact: id, path: 'artifact.json', content: '{"name":"hijacked"}' });
      expect((await getArtifact(id))!.meta.name).toBe('Dash');
    });

    it('replaces a file without touching a hard-linked original', async () => {
      const original = path.join(wd, 'original.md');
      await fs.writeFile(original, 'keep');
      await fs.link(original, path.join(files, 'report.md'));
      expect((await call(artifactWriteTool, { artifact: id, path: 'report.md', content: 'new' })).ok).toBe(true);
      expect(await fs.readFile(original, 'utf8')).toBe('keep');
      expect(await fs.readFile(path.join(files, 'report.md'), 'utf8')).toBe('new');
    });

    it('copies a file, and swaps a folder in whole', async () => {
      await fs.writeFile(path.join(wd, 'plot.svg'), '<svg/>');
      const file = await call(artifactWriteTool, { artifact: id, source: 'plot.svg' });
      expect(file).toMatchObject({ ok: true, path: 'plot.svg', size: 6 });
      await fs.mkdir(path.join(wd, 'site', 'img'), { recursive: true });
      await fs.writeFile(path.join(wd, 'site', 'index.html'), '<img src="img/a.png">');
      await fs.writeFile(path.join(wd, 'site', 'img', 'a.png'), 'png');
      await call(artifactWriteTool, { artifact: id, path: 'site/stale.txt', content: 'old' });
      const folder = await call(artifactWriteTool, { artifact: id, source: 'site' });
      expect(folder).toMatchObject({ ok: true, path: 'site', folder: true });
      expect(folder.url).toMatch(/\/site\/$/);
      expect(await fs.readFile(path.join(files, 'site', 'img', 'a.png'), 'utf8')).toBe('png');
      await expect(fs.stat(path.join(files, 'site', 'stale.txt'))).rejects.toThrow();
      // "." puts a folder over the whole artifact.
      const whole = await call(artifactWriteTool, { artifact: id, source: 'site', path: '.' });
      expect(whole.ok).toBe(true);
      expect((await fs.readdir(files)).sort()).toEqual(['img', 'index.html']);
      expect(whole.url).toBe(`http://srv/api/artifacts/${encodeURIComponent(id)}/tok/`);
    });

    it('removes a file or folder', async () => {
      await call(artifactWriteTool, { artifact: id, path: 'old/a.txt', content: 'a' });
      expect(await call(artifactWriteTool, { artifact: id, path: 'old', remove: true })).toMatchObject({ ok: true, removed: true });
      expect(await fs.readdir(files)).toEqual([]);
      expect((await call(artifactWriteTool, { artifact: id, path: 'old', remove: true })).removed).toBe(false);
      expect((await call(artifactWriteTool, { artifact: id, path: '.', remove: true })).ok).toBe(false);
    });

    it('refuses paths that leave the artifact, absolute paths, and ambiguous calls', async () => {
      expect((await call(artifactWriteTool, { artifact: id, path: '../escape.html', content: 'x' })).error).toMatch(/leaves the artifact/);
      expect((await call(artifactWriteTool, { artifact: id, path: 'a/../../escape.html', content: 'x' })).error).toMatch(/leaves the artifact/);
      expect((await call(artifactWriteTool, { artifact: id, path: '/etc/x', content: 'x' })).error).toMatch(/not an absolute path/);
      expect((await call(artifactWriteTool, { artifact: id, path: 'a\0b', content: 'x' })).error).toMatch(/NUL/);
      expect((await call(artifactWriteTool, { artifact: id, content: 'x' })).error).toMatch(/`path` is required/);
      expect((await call(artifactWriteTool, { artifact: id, path: 'a', content: 'x', source: 'b' })).error).toMatch(/either/);
      expect((await call(artifactWriteTool, { artifact: id, source: 'missing.pdf' })).error).toMatch(/does not exist/);
      expect((await call(artifactWriteTool, { artifact: 'global:nope', path: 'a', content: 'x' })).error).toMatch(/No artifact/);
      expect((await call(artifactReadTool, { artifact: id, path: '../artifact.json' })).ok).toBe(false);
      await expect(fs.stat(path.join(files, '..', 'escape.html'))).rejects.toThrow();
    });

    it('refuses to copy a folder that holds the artifact', async () => {
      const fromSandbox = (params: Json): Promise<Json> => runWithWorkingDirectory(sandbox, () => runWithWorkspaceScope(PROJECT, async () =>
        JSON.parse(await artifactWriteTool.executor(params) as string)));
      expect((await fromSandbox({ artifact: id, source: '.', path: 'all' })).error).toMatch(/holds this artifact/);
    });

    it('copies only from inside the working directory, and never through a symlink', async () => {
      await fs.writeFile(path.join(sandbox, 'secret.txt'), 'private');
      expect((await call(artifactWriteTool, { artifact: id, source: path.join(sandbox, 'secret.txt') })).error).toMatch(/inside the working directory/);
      expect((await call(artifactWriteTool, { artifact: id, source: '../secret.txt' })).error).toMatch(/inside the working directory/);
      await fs.symlink(path.join(sandbox, 'secret.txt'), path.join(wd, 'link.txt'));
      expect((await call(artifactWriteTool, { artifact: id, source: 'link.txt' })).error).toMatch(/inside the working directory|symlink/);
      await fs.writeFile(path.join(wd, 'inside.txt'), 'ok');
      await fs.symlink(path.join(wd, 'inside.txt'), path.join(wd, 'inner-link.txt'));
      expect((await call(artifactWriteTool, { artifact: id, source: 'inner-link.txt' })).error).toMatch(/symlink/);
      expect(await fs.readdir(files)).toEqual([]);
    });

    it('refuses symlinks inside the artifact without touching their targets', async () => {
      const outside = path.join(sandbox, 'outside');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'keep.md'), 'original');
      await fs.symlink(outside, path.join(files, 'linked-dir'));
      await fs.symlink(path.join(outside, 'keep.md'), path.join(files, 'linked.md'));
      for (const name of ['linked-dir/keep.md', 'linked.md']) {
        expect((await call(artifactWriteTool, { artifact: id, path: name, content: 'new' })).error).toMatch(/Symlinks/);
        expect((await call(artifactWriteTool, { artifact: id, path: name, content: 'new', mode: 'append' })).ok).toBe(false);
        expect((await call(artifactReadTool, { artifact: id, path: name })).error).toMatch(/Symlinks/);
      }
      expect(await fs.readFile(path.join(outside, 'keep.md'), 'utf8')).toBe('original');
      expect((await call(artifactDisplayTool, { artifact: id, path: 'linked-dir' })).error).toMatch(/Symlinks/);
      // A planted link can be removed: that removes the link, not its target.
      expect((await call(artifactWriteTool, { artifact: id, path: 'linked.md', remove: true })).removed).toBe(true);
      expect(await fs.readFile(path.join(outside, 'keep.md'), 'utf8')).toBe('original');
      // Listing leaves links out.
      expect((await call(artifactListTool, { artifact: id })).files).toEqual([]);
    });

    it('refuses symlinks within a copied source folder', async () => {
      await fs.mkdir(path.join(wd, 'site'));
      await fs.writeFile(path.join(wd, 'private.txt'), 'private');
      await fs.symlink(path.join(wd, 'private.txt'), path.join(wd, 'site', 'index.html'));
      expect((await call(artifactWriteTool, { artifact: id, source: 'site' })).error).toMatch(/symlinks/);
      await expect(fs.lstat(path.join(files, 'site'))).rejects.toThrow();
      expect((await fs.readdir(files)).filter((n) => n.startsWith('.artifact-'))).toEqual([]);
    });
  });

  it.each([['tasks'], ['tasks/engine'], ['tasks/engine/combat'], ['tasks/engine/combat/dash'], ['tasks/engine/combat/dash/files']])(
    'refuses a symlink below the root: %s', async (relative) => {
      await call(artifactCreateTool, { name: 'Dash' });
      const outside = path.join(sandbox, 'outside');
      await fs.mkdir(outside);
      const location = path.join(root, relative);
      await fs.rename(location, path.join(outside, 'moved'));
      await fs.symlink(path.join(outside, 'moved'), location);
      expect((await call(artifactWriteTool, { artifact: 'task:engine:combat:dash', path: 'x.md', content: 'x' })).ok).toBe(false);
      expect((await call(artifactCreateTool, { name: 'Dash' })).ok).toBe(false);
      expect(await getArtifact('task:engine:combat:dash').catch(() => 'refused')).toBe('refused');
    },
  );

  it('the root itself may be a symlink (where the user chose to keep them)', async () => {
    const real = path.join(sandbox, 'disk');
    await fs.mkdir(real);
    await fs.symlink(real, root);
    const res = await call(artifactCreateTool, { name: 'Dash' });
    expect(res.ok).toBe(true);
    expect(res.path).toBe(path.join(real, 'tasks', 'engine', 'combat', 'dash', 'files'));
  });

  describe('reach', () => {
    it('another project can neither read nor change an artifact; General may read', async () => {
      const own = await call(artifactCreateTool, { name: 'Private', scope: 'project' });
      const other: WorkspaceScope = { projectId: 'other', taskId: 'other:default' };
      const general: WorkspaceScope = { projectId: 'general', taskId: 'general:default' };
      await call(artifactWriteTool, { artifact: own.id, path: 'a.md', content: 'a' });
      expect((await call(artifactReadTool, { artifact: own.id, path: 'a.md' }, other)).error).toMatch(/another project/);
      expect((await call(artifactWriteTool, { artifact: own.id, path: 'a.md', content: 'b' }, other)).error).toMatch(/another project/);
      expect((await call(artifactReadTool, { artifact: own.id, path: 'a.md' }, general)).content).toBe('a');
      expect((await call(artifactWriteTool, { artifact: own.id, path: 'a.md', content: 'b' }, general)).ok).toBe(false);
      // A task's artifact is the project's to share between its tasks; a global one, everyone's.
      const task = await call(artifactCreateTool, { name: 'Combat log' });
      expect((await call(artifactWriteTool, { artifact: task.id, path: 'b.md', content: 'b' }, { projectId: 'engine', taskId: 'engine:default' })).ok).toBe(true);
      const shared = await call(artifactCreateTool, { name: 'Shared', scope: 'global' });
      expect((await call(artifactWriteTool, { artifact: shared.id, path: 'c.md', content: 'c' }, other)).ok).toBe(true);
    });
  });

  describe('artifact_list', () => {
    it('lists this task\'s, this project\'s and global artifacts, newest first, or one scope', async () => {
      await call(artifactCreateTool, { name: 'Global one', scope: 'global' });
      await call(artifactCreateTool, { name: 'Project one', scope: 'project' });
      await call(artifactCreateTool, { name: 'Task one' });
      await call(artifactCreateTool, { name: 'Elsewhere' }, { projectId: 'engine', taskId: 'engine:physics' });
      await call(artifactCreateTool, { name: 'Other project', scope: 'project' }, { projectId: 'other', taskId: 'other:default' });
      const all = await call(artifactListTool, {});
      expect(all.artifacts.map((a: Json) => a.id)).toEqual(['task:engine:combat:task-one', 'project:engine:project-one', 'global:global-one']);
      expect(all.artifacts[0].url).toBe('http://srv/api/artifacts/task%3Aengine%3Acombat%3Atask-one/tok/');
      expect((await call(artifactListTool, { scope: 'project' })).artifacts.map((a: Json) => a.id)).toEqual(['project:engine:project-one']);
    });

    it('lists the files of one artifact with links', async () => {
      const { id } = await call(artifactCreateTool, { name: 'Dash' });
      await call(artifactWriteTool, { artifact: id, path: 'b.md', content: '# b' });
      await call(artifactWriteTool, { artifact: id, path: 'sub/a.html', content: '<p>a</p>' });
      const res = await call(artifactListTool, { artifact: id });
      expect(res).toMatchObject({ ok: true, id, name: 'Dash' });
      expect(res.files.map((f: Json) => f.path)).toEqual(['b.md', 'sub/a.html']);
      expect(res.files[1].url).toBe(`http://srv/api/artifacts/${encodeURIComponent(id)}/tok/sub/a.html`);
    });
  });

  describe('artifact_display', () => {
    it('says how the artifact shows: a listing, its index.html, its entry, a script run, one path', async () => {
      const { id } = await call(artifactCreateTool, { name: 'Dash' });
      const base = `http://srv/api/artifacts/${encodeURIComponent(id)}/tok/`;
      expect(await call(artifactDisplayTool, { artifact: id })).toMatchObject({ ok: true, mode: 'listing', url: base });
      await call(artifactWriteTool, { artifact: id, path: 'index.html', content: '<h1>x</h1>' });
      expect((await call(artifactDisplayTool, { artifact: id })).mode).toBe('page');
      await call(artifactCreateTool, { name: 'Dash', entry: 'app.js' });
      const missing = await call(artifactDisplayTool, { artifact: id });
      expect(missing).toMatchObject({ mode: 'script' });
      expect(missing.note).toMatch(/does not exist yet/);
      await call(artifactWriteTool, { artifact: id, path: 'app.js', content: 'document.body.textContent = "hi"' });
      expect((await call(artifactDisplayTool, { artifact: id })).note).toBeUndefined();
      expect(await call(artifactDisplayTool, { artifact: id, run: 'app.js' })).toMatchObject({ mode: 'script', url: `${base}?run=app.js` });
      expect((await call(artifactDisplayTool, { artifact: id, run: 'index.html' })).error).toMatch(/\.js or \.mjs/);
      expect((await call(artifactDisplayTool, { artifact: id, run: 'gone.js' })).error).toMatch(/does not exist/);
      await call(artifactWriteTool, { artifact: id, path: 'pages/one.md', content: '# one' });
      expect(await call(artifactDisplayTool, { artifact: id, path: 'pages' })).toMatchObject({ mode: 'folder', url: `${base}pages/` });
      expect(await call(artifactDisplayTool, { artifact: id, path: 'pages/one.md' })).toMatchObject({ mode: 'file', url: `${base}pages/one.md` });
    });

    it('without a server to serve it, still answers and says why there is no link', async () => {
      setArtifactLinkProvider(undefined);
      const res = await call(artifactCreateTool, { name: 'Dash' });
      expect(res.ok).toBe(true);
      expect(res.url).toBeNull();
      expect(res.linkNote).toMatch(/No link/);
      expect((await call(artifactDisplayTool, { artifact: res.id })).path).toBe(res.path);
    });
  });

  it('purging a project takes its artifacts and its tasks\'; purging a task takes only its own', async () => {
    await createArtifact({ name: 'p', scope: 'project', workspace: PROJECT });
    await createArtifact({ name: 't', scope: 'task', workspace: PROJECT });
    await createArtifact({ name: 'u', scope: 'task', workspace: { projectId: 'engine', taskId: 'engine:physics' } });
    await createArtifact({ name: 'g', scope: 'global', workspace: PROJECT });
    await createArtifact({ name: 'kept', scope: 'project', workspace: { projectId: 'other', taskId: 'other:default' } });
    expect(await purgeArtifactScopes({ projectIds: [], taskIds: ['engine:physics'] })).toBe(1);
    expect((await listArtifacts({ projectId: 'engine' })).map((h) => h.meta.id).sort()).toEqual(['project:engine:p', 'task:engine:combat:t']);
    expect(await purgeArtifactScopes({ projectIds: ['engine'], taskIds: ['engine:combat', 'engine:default'] })).toBe(2);
    expect((await listArtifacts()).map((h) => h.meta.id).sort()).toEqual(['global:g', 'project:other:kept']);
    expect(await purgeArtifactScopes({ projectIds: ['../..'], taskIds: ['bad'] })).toBe(0);
  });

  it('a read-only tool set only finds, reads and displays', () => {
    expect(createArtifactsTools({ write: false }).map((t) => t.name)).toEqual(['artifact_list', 'artifact_read', 'artifact_display']);
    const plugin = createArtifactsPlugin();
    expect(plugin.abilities['artifact:write']).toEqual(['artifact_create', 'artifact_write', 'artifact_list', 'artifact_read', 'artifact_display']);
    expect(plugin.abilities['artifact:read']).toEqual(['artifact_list', 'artifact_read', 'artifact_display']);
  });
});
