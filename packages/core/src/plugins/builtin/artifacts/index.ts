/**
 * Tools over artifacts (`services/artifacts.ts`): folders a run keeps up to
 * date for the user — created once, written and read back across sessions,
 * and displayed as a page or as a script run in one. Every chat carries them
 * (`SessionManager.attachToolSources`), persona subagents too (the reading
 * half when read-only), and Claude Code / Codex through the knowledge bridge.
 */
import * as path from 'node:path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSessionContext } from '../../../lib/session-context.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import {
  ARTIFACT_SCOPES,
  artifactPathKind,
  artifactReachableFrom,
  copyIntoArtifact,
  createArtifact,
  getArtifact,
  getArtifactLinkProvider,
  listArtifactFiles,
  listArtifacts,
  normalizeArtifactPath,
  readArtifactFile,
  removeArtifactPath,
  writeArtifactFile,
  type ArtifactHandle,
  type ArtifactLinkOptions,
  type ArtifactMeta,
  type ArtifactScope,
} from '../../../services/artifacts.js';
import { defaultTaskId, GENERAL_PROJECT_ID, getWorkspaceScope } from '../../../services/workspace/index.js';
import type { NativePlugin } from '../../types.js';

/** Abilities a workflow state declares to get the tools. */
export const ARTIFACTS_WRITE_ABILITY = 'artifact:write';
export const ARTIFACTS_READ_ABILITY = 'artifact:read';

export const ARTIFACT_CREATE_TOOL_NAME = 'artifact_create';
export const ARTIFACT_WRITE_TOOL_NAME = 'artifact_write';
export const ARTIFACT_READ_TOOL_NAME = 'artifact_read';
export const ARTIFACT_LIST_TOOL_NAME = 'artifact_list';
export const ARTIFACT_DISPLAY_TOOL_NAME = 'artifact_display';

/** The tools that change nothing. */
export const ARTIFACT_READ_TOOL_NAMES = [ARTIFACT_LIST_TOOL_NAME, ARTIFACT_READ_TOOL_NAME, ARTIFACT_DISPLAY_TOOL_NAME] as const;

/** Files `artifact_list` reports at most for one artifact. */
const FILE_LIST_LIMIT = 200;
/** Bytes `artifact_read` returns at most per call. */
const READ_LIMIT = 200_000;

const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs']);

function fail(message: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error: message, ...extra });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function flag(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

function isScript(file: string): boolean {
  return SCRIPT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function linkTo(meta: ArtifactMeta, relative = '', options?: ArtifactLinkOptions): string | null {
  return getArtifactLinkProvider()?.link(meta, relative, options) ?? null;
}

const NO_LINK = 'No link: this process serves no artifacts. The files are on disk at `path`.';

/** The artifact an `artifact` argument names, if this session may reach it. */
async function open(value: unknown, access: 'read' | 'write'): Promise<ArtifactHandle | { error: string }> {
  const id = str(value);
  if (!id) return { error: 'Name the artifact with `artifact` (its id, as artifact_create or artifact_list returned it).' };
  const handle = await getArtifact(id);
  if (!handle) return { error: `No artifact '${id}'. artifact_list shows the ones this session can reach.` };
  if (!artifactReachableFrom(handle.meta, getWorkspaceScope(), access)) {
    return { error: `Artifact '${id}' belongs to another project; this session cannot ${access === 'read' ? 'read' : 'change'} it.` };
  }
  return handle;
}

function described(meta: ArtifactMeta): Record<string, unknown> {
  return {
    id: meta.id,
    name: meta.name,
    scope: meta.scope,
    ...(meta.projectId ? { projectId: meta.projectId } : {}),
    ...(meta.taskId ? { taskId: meta.taskId } : {}),
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.entry ? { entry: meta.entry } : {}),
    ...(meta.scripts ? { scripts: true } : {}),
    updatedAt: meta.updatedAt,
  };
}

const ARTIFACT_PARAM = {
  name: 'artifact',
  type: 'string',
  description: 'The artifact\'s id, e.g. "task:my-project:default:bench-dashboard" (artifact_create and artifact_list return it).',
  required: true,
};

export const artifactCreateTool: Tool = {
  name: ARTIFACT_CREATE_TOOL_NAME,
  description:
    'Create an artifact: a folder you keep up to date for the user across sessions (a dashboard, a status page, ' +
    'a results table that grows), unlike deliverable_publish, which hands over a finished file once. It is filed ' +
    'under this task (default), this project, or globally, and kept outside the working directory. Calling it ' +
    'again with the same name in the same scope returns the existing artifact (applying any description, entry or ' +
    'scripts given), so call it to find one too. Fill it with artifact_write; give the user `url`, which displays ' +
    'it: its `entry` (a page, or a .js script run in a generated page that can fetch the artifact\'s own files), ' +
    'else its index.html, else a listing.',
  parameters: [
    { name: 'name', type: 'string', description: 'A short name, e.g. "Benchmark dashboard"; its slug becomes part of the id.', required: true },
    { name: 'scope', type: 'string', description: '"task" (default: this session\'s task), "project" (this session\'s project) or "global".', required: false, enum: [...ARTIFACT_SCOPES] },
    { name: 'description', type: 'string', description: 'What it shows and how it is kept up to date, for the next agent that finds it.', required: false },
    { name: 'entry', type: 'string', description: 'The file it opens with, e.g. "index.html" or "app.js" (a script runs in a page of its own).', required: false },
    { name: 'scripts', type: 'boolean', description: 'Let its HTML pages run scripts (sandboxed). Off by default; a script entry always runs.', required: false },
  ],
  executor: async (params) => {
    try {
      const scope = (str(params.scope) ?? 'task') as ArtifactScope;
      if (!ARTIFACT_SCOPES.includes(scope)) return fail('`scope` is "task", "project" or "global".');
      const { handle, created } = await createArtifact({
        name: typeof params.name === 'string' ? params.name : '',
        scope,
        workspace: getWorkspaceScope(),
        description: typeof params.description === 'string' ? params.description : undefined,
        entry: typeof params.entry === 'string' ? params.entry : undefined,
        scripts: flag(params.scripts),
        by: getSessionContext()?.sessionId,
      });
      const url = linkTo(handle.meta);
      return JSON.stringify({
        ok: true,
        created,
        ...described(handle.meta),
        path: handle.files,
        url,
        ...(created ? {} : { note: 'An artifact of that name already existed in this scope; this is it.' }),
        ...(url ? {} : { linkNote: NO_LINK }),
      });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const artifactWriteTool: Tool = {
  name: ARTIFACT_WRITE_TOOL_NAME,
  description:
    'Write a file into an artifact, replacing what was there (or appending with mode "append"), copy a file or ' +
    'folder into it from `source`, or delete a file or folder in it with `remove`. Each write lands whole (written ' +
    'aside, then renamed into place), so a viewer never sees half a file. Relative links and fetches between the ' +
    'artifact\'s files work when it is displayed.',
  parameters: [
    ARTIFACT_PARAM,
    { name: 'path', type: 'string', description: 'Path inside the artifact, e.g. "index.html" or "data/runs.jsonl". With `source` it defaults to the source\'s name; "." copies a folder over the whole artifact.', required: false },
    { name: 'content', type: 'string', description: 'The file\'s content. Text unless `encoding` is "base64".', required: false },
    { name: 'encoding', type: 'string', description: '"utf8" (default) or "base64" for binary `content`.', required: false, enum: ['utf8', 'base64'] },
    { name: 'mode', type: 'string', description: '"replace" (default) or "append" (add `content` to the end of the file).', required: false, enum: ['replace', 'append'] },
    { name: 'source', type: 'string', description: 'A file or folder to copy in instead of `content` (relative to the working directory, or absolute). A folder replaces whatever was at `path`.', required: false },
    { name: 'remove', type: 'boolean', description: 'Delete the file or folder at `path` instead of writing.', required: false },
  ],
  executor: async (params) => {
    try {
      const handle = await open(params.artifact, 'write');
      if ('error' in handle) return fail(handle.error);
      const by = getSessionContext()?.sessionId;
      const rawPath = typeof params.path === 'string' ? params.path : '';
      const content = typeof params.content === 'string' ? params.content : undefined;
      const source = str(params.source);

      if (flag(params.remove)) {
        const relative = normalizeArtifactPath(rawPath);
        if (typeof relative !== 'string') return fail(relative.error);
        const removed = await removeArtifactPath(handle, relative, { by });
        return JSON.stringify({ ok: true, artifact: handle.meta.id, path: relative, removed });
      }
      if ((content === undefined) === (source === undefined)) return fail('Give either `content` (with `path`) or `source`.');

      let relative: string;
      let written: { path: string; size?: number; folder?: boolean };
      if (source !== undefined) {
        const from = path.resolve(getEffectiveWorkingDirectory(), source);
        const wanted = rawPath.trim() === '.' ? '.' : normalizeArtifactPath(rawPath.trim() || path.basename(from));
        if (typeof wanted !== 'string') return fail(wanted.error);
        relative = wanted;
        written = await copyIntoArtifact(handle, relative, from, { by });
      } else {
        const wanted = normalizeArtifactPath(rawPath);
        if (typeof wanted !== 'string') return fail(rawPath ? wanted.error : '`path` is required with `content`.');
        relative = wanted;
        const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
        written = await writeArtifactFile(handle, relative, Buffer.from(content!, encoding), { append: params.mode === 'append', by });
      }
      const url = linkTo(handle.meta, relative === '.' ? '' : relative, { isDir: written.folder });
      return JSON.stringify({
        ok: true,
        artifact: handle.meta.id,
        path: relative,
        ...(written.folder ? { folder: true } : { size: written.size }),
        file: written.path,
        url,
        displayUrl: linkTo(handle.meta),
      });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const artifactReadTool: Tool = {
  name: ARTIFACT_READ_TOOL_NAME,
  description:
    'Read a file of an artifact, to update it or answer from it (text as is, binary as base64). Long files come in ' +
    `parts of ${READ_LIMIT.toLocaleString('en')} bytes: pass \`offset\` to read on.`,
  parameters: [
    ARTIFACT_PARAM,
    { name: 'path', type: 'string', description: 'Path inside the artifact.', required: true },
    { name: 'offset', type: 'integer', description: 'Byte offset to start at (default 0).', required: false },
  ],
  executor: async (params) => {
    try {
      const handle = await open(params.artifact, 'read');
      if ('error' in handle) return fail(handle.error);
      const relative = normalizeArtifactPath(typeof params.path === 'string' ? params.path : '');
      if (typeof relative !== 'string') return fail(relative.error);
      const read = await readArtifactFile(handle, relative, { offset: Number(params.offset) || 0, maxBytes: READ_LIMIT });
      return JSON.stringify({ ok: true, artifact: handle.meta.id, path: relative, ...read });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const artifactListTool: Tool = {
  name: ARTIFACT_LIST_TOOL_NAME,
  description:
    'List artifacts, or the files of one. Without `artifact`: the artifacts of this task, this project and the ' +
    'global ones (or of one `scope`), newest first, each with its id and link, so you can find one to update ' +
    'before creating another. With `artifact`: its files, each with its link.',
  parameters: [
    { ...ARTIFACT_PARAM, required: false, description: 'An artifact id, to list its files.' },
    { name: 'scope', type: 'string', description: 'Only artifacts of this scope: "task", "project" or "global".', required: false, enum: [...ARTIFACT_SCOPES] },
  ],
  executor: async (params) => {
    try {
      if (str(params.artifact)) {
        const handle = await open(params.artifact, 'read');
        if ('error' in handle) return fail(handle.error);
        const { files, truncated } = await listArtifactFiles(handle, { limit: FILE_LIST_LIMIT });
        const displayUrl = linkTo(handle.meta);
        return JSON.stringify({
          ok: true,
          ...described(handle.meta),
          path: handle.files,
          url: displayUrl,
          files: files.map((f) => ({ ...f, url: linkTo(handle.meta, f.path) })),
          ...(truncated ? { truncated: true } : {}),
          ...(displayUrl ? {} : { linkNote: NO_LINK }),
        });
      }
      const scope = str(params.scope) as ArtifactScope | undefined;
      if (scope && !ARTIFACT_SCOPES.includes(scope)) return fail('`scope` is "task", "project" or "global".');
      const workspace = getWorkspaceScope() ?? { projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) };
      const found: ArtifactHandle[] = [];
      if (!scope || scope === 'task') found.push(...await listArtifacts({ scope: 'task', taskId: workspace.taskId }));
      if (!scope || scope === 'project') found.push(...await listArtifacts({ scope: 'project', projectId: workspace.projectId }));
      if (!scope || scope === 'global') found.push(...await listArtifacts({ scope: 'global' }));
      found.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
      return JSON.stringify({
        ok: true,
        artifacts: found.map((h) => ({ ...described(h.meta), url: linkTo(h.meta) })),
      });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const artifactDisplayTool: Tool = {
  name: ARTIFACT_DISPLAY_TOOL_NAME,
  description:
    'Get the link that shows an artifact to the user in their browser: the artifact itself (its entry, index.html, ' +
    'or a listing), one file or folder in it (`path`), or a script in it run in a generated page (`run`, a .js or ' +
    '.mjs file; it can fetch the artifact\'s own files by relative URL, nothing else). Pages are sandboxed. The link ' +
    'always shows the current files: write, then hand the same link out again.',
  parameters: [
    ARTIFACT_PARAM,
    { name: 'path', type: 'string', description: 'A file or folder inside the artifact to link instead of the artifact itself.', required: false },
    { name: 'run', type: 'string', description: 'A .js or .mjs file inside the artifact to run in a generated page.', required: false },
  ],
  executor: async (params) => {
    try {
      const handle = await open(params.artifact, 'read');
      if ('error' in handle) return fail(handle.error);
      const run = str(params.run);
      const at = str(params.path);
      if (run && at) return fail('Give `path` or `run`, not both.');
      const has = async (p: string) => (await artifactPathKind(handle, p)) === 'file';
      let url: string | null;
      let mode: string;
      let note: string | undefined;
      if (run) {
        const script = normalizeArtifactPath(run);
        if (typeof script !== 'string') return fail(script.error.replace('`path`', '`run`'));
        if (!isScript(script)) return fail('`run` is a .js or .mjs file.');
        if (!(await has(script))) return fail(`"${script}" does not exist in this artifact.`);
        url = linkTo(handle.meta, '', { query: { run: script } });
        mode = 'script';
      } else if (at) {
        const relative = normalizeArtifactPath(at);
        if (typeof relative !== 'string') return fail(relative.error);
        const kind = await artifactPathKind(handle, relative);
        if (!kind) return fail(`"${relative}" does not exist in this artifact.`);
        const isDir = kind === 'dir';
        url = linkTo(handle.meta, relative, { isDir });
        mode = isDir ? 'folder' : 'file';
      } else {
        url = linkTo(handle.meta);
        const entry = handle.meta.entry;
        mode = entry ? (isScript(entry) ? 'script' : 'page') : (await has('index.html')) ? 'page' : 'listing';
        if (entry && !(await has(entry))) note = `Its entry "${entry}" does not exist yet: write it with artifact_write.`;
      }
      return JSON.stringify({
        ok: true,
        artifact: handle.meta.id,
        mode,
        url,
        ...(note ? { note } : {}),
        ...(url ? {} : { linkNote: NO_LINK, path: handle.files }),
      });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

/** The tools, for wiring outside the plugin (every chat, persona subagents, the coding bridge). */
export function createArtifactsTools(options: { write?: boolean } = {}): Tool[] {
  const read = [artifactListTool, artifactReadTool, artifactDisplayTool];
  return options.write === false ? read : [artifactCreateTool, artifactWriteTool, ...read];
}

export function createArtifactsPlugin(): NativePlugin {
  return {
    name: 'artifacts',
    version: '0.1.0',
    description:
      'Folders kept up to date for the user across sessions (dashboards, status pages), scoped to a task, a project ' +
      'or globally, displayed as a page or a script. Tools: artifact_create, artifact_write, artifact_read, ' +
      'artifact_list, artifact_display.',
    abilities: {
      [ARTIFACTS_WRITE_ABILITY]: [ARTIFACT_CREATE_TOOL_NAME, ARTIFACT_WRITE_TOOL_NAME, ...ARTIFACT_READ_TOOL_NAMES],
      [ARTIFACTS_READ_ABILITY]: [...ARTIFACT_READ_TOOL_NAMES],
    },
    tools: createArtifactsTools(),
  };
}
