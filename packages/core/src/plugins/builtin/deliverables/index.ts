import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSessionContext } from '../../../lib/session-context.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import { DELIVERABLES_DIR, getDeliverableLinkProvider, rejectDeliverableSymlinks, resolveDeliverablesDir } from '../../../services/deliverables.js';
import type { NativePlugin } from '../../types.js';

/** Abilities a workflow state declares to get the tools. */
export const DELIVERABLES_WRITE_ABILITY = 'deliverable:write';
export const DELIVERABLES_READ_ABILITY = 'deliverable:read';

export const DELIVERABLE_PUBLISH_TOOL_NAME = 'deliverable_publish';
export const DELIVERABLE_LIST_TOOL_NAME = 'deliverable_list';

/** Entries `deliverable_list` reports at most. */
const LIST_LIMIT = 200;

function fail(message: string): string {
  return JSON.stringify({ ok: false, error: message });
}

function within(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Where a deliverable named `name` goes, or an error. A name is a relative
 * path inside the folder (`report.html`, `bench/results.pdf`); it may not
 * climb out of it.
 */
function targetFor(dir: string, name: string): string | { error: string } {
  const trimmed = name.trim().replace(/\\/g, '/');
  if (!trimmed) return { error: '`name` is empty.' };
  if (path.isAbsolute(trimmed)) return { error: '`name` is a path inside the deliverables folder, not an absolute path.' };
  if (trimmed.split('/').includes('..') || trimmed.includes('\0')) return { error: '`name` leaves the deliverables folder or contains a NUL.' };
  const target = path.resolve(dir, trimmed);
  if (!within(dir, target) || target === dir) return { error: `\`name\` "${name}" leaves the deliverables folder.` };
  return target;
}

async function linkFor(absolutePath: string): Promise<{ url: string | null; note?: string }> {
  const sessionId = getSessionContext()?.sessionId;
  const links = getDeliverableLinkProvider();
  if (!sessionId || !links) {
    return { url: null, note: 'No link: this run has no session the server can serve it under. The file is on disk at `path`.' };
  }
  try {
    const link = await links.link(sessionId, absolutePath);
    if (link) return { url: link.url };
    return { url: null, note: 'No link: this session\'s project directory does not hold the file (the run works elsewhere). The file is on disk at `path`.' };
  } catch (err) {
    return { url: null, note: `No link: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function walk(dir: string, base: string, out: Array<{ path: string; size: number; modified: string }>): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= LIST_LIMIT) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile()) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat) out.push({ path: path.relative(base, full).split(path.sep).join('/'), size: stat.size, modified: stat.mtime.toISOString() });
    }
  }
}

export const deliverablePublishTool: Tool = {
  name: DELIVERABLE_PUBLISH_TOOL_NAME,
  description:
    'Publish a file for the user — an HTML report, a PDF, a markdown write-up, a chart, a CSV — and get a link ' +
    'that opens it in their browser (HTML rendered, PDF in the viewer, markdown as a page). Use it for anything ' +
    `the user should look at, rather than naming a path on disk. Files go to \`${DELIVERABLES_DIR}/\` in the ` +
    'working directory. Either write `content` under `name`, or copy an existing file or folder from `source` ' +
    '(a folder keeps an HTML page together with its images and styles; its index.html is linked). ' +
    'Relative links between files in the folder work. HTML pages run their scripts, sandboxed apart from the ' +
    'app; fetch/XHR are blocked, so inline data or load it with `<script src>`. `?scripts=0` on a link turns ' +
    'them off. Give the user the returned `url`.',
  parameters: [
    {
      name: 'name',
      type: 'string',
      description: 'File name (or path) inside the deliverables folder, e.g. "perf-report.html" or "bench/summary.md". ' +
        'Required with `content`; with `source` it defaults to the source\'s own name.',
      required: false,
    },
    {
      name: 'content',
      type: 'string',
      description: 'The file\'s content. Text unless `encoding` is "base64".',
      required: false,
    },
    {
      name: 'encoding',
      type: 'string',
      description: '"utf8" (default) or "base64" for binary `content`.',
      required: false,
      enum: ['utf8', 'base64'],
    },
    {
      name: 'source',
      type: 'string',
      description: 'An existing file or folder to publish instead of `content` (relative to the working directory, or absolute). ' +
        'A file already in the deliverables folder is linked as it is.',
      required: false,
    },
  ],
  executor: async (params) => {
    try {
      const workingDirectory = getEffectiveWorkingDirectory();
      const dir = await resolveDeliverablesDir(workingDirectory);
      const name = typeof params.name === 'string' ? params.name : '';
      const content = typeof params.content === 'string' ? params.content : undefined;
      const source = typeof params.source === 'string' && params.source.trim() ? params.source.trim() : undefined;
      if ((content === undefined) === (source === undefined)) return fail('Give either `content` (with `name`) or `source`.');

      let target: string;
      if (source !== undefined) {
        const from = path.resolve(workingDirectory, source);
        const stat = await fs.stat(from).catch(() => null);
        if (!stat) return fail(`\`source\` "${source}" does not exist.`);
        await fs.mkdir(dir, { recursive: true });
        const realDir = await fs.realpath(dir);
        const realFrom = await fs.realpath(from);
        if (within(realDir, realFrom) && !name) {
          target = realFrom;
        } else {
          const t = targetFor(realDir, name || path.basename(from));
          if (typeof t !== 'string') return fail(t.error);
          target = t;
          if (within(realFrom, target)) return fail('`source` is a folder holding the deliverables folder; publish a file or a narrower folder.');
          await rejectDeliverableSymlinks(realDir, target);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.cp(realFrom, target, {
            recursive: true, force: true,
            filter: async (src, dest) => {
              if ((await fs.lstat(src)).isSymbolicLink()) throw new Error('Source folders must not contain symlinks.');
              await rejectDeliverableSymlinks(realDir, dest);
              return true;
            },
          });
        }
      } else {
        if (!name) return fail('`name` is required with `content`.');
        const t = targetFor(dir, name);
        if (typeof t !== 'string') return fail(t.error);
        target = t;
        await rejectDeliverableSymlinks(dir, target);
        await fs.mkdir(path.dirname(target), { recursive: true });
        const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
        const temporary = path.join(path.dirname(target), `.deliverable-${randomUUID()}`);
        try {
          await fs.writeFile(temporary, Buffer.from(content!, encoding), { flag: 'wx' });
          await fs.rename(temporary, target);
        } finally {
          await fs.rm(temporary, { force: true });
        }
      }

      const stat = await fs.stat(target);
      let linked = target;
      if (stat.isDirectory()) {
        const index = path.join(target, 'index.html');
        if (await fs.stat(index).then((s) => s.isFile(), () => false)) linked = index;
      }
      const { url, note } = await linkFor(linked);
      const folder = await linkFor(dir);
      return JSON.stringify({
        ok: true,
        path: linked,
        name: path.relative(dir, linked).split(path.sep).join('/') || '.',
        ...(stat.isFile() ? { size: stat.size } : { folder: true }),
        url,
        ...(folder.url ? { folderUrl: folder.url } : {}),
        ...(note ? { note } : {}),
      });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const deliverableListTool: Tool = {
  name: DELIVERABLE_LIST_TOOL_NAME,
  description:
    `List the deliverables published from this working directory (\`${DELIVERABLES_DIR}/\`) with a link to each, ` +
    'so you can hand the user a link to something published earlier, by you or another agent.',
  parameters: [],
  executor: async () => {
    try {
      const dir = await resolveDeliverablesDir(getEffectiveWorkingDirectory());
      const files: Array<{ path: string; size: number; modified: string }> = [];
      await walk(dir, dir, files);
      const folder = await linkFor(dir);
      const entries = await Promise.all(files.map(async (f) => ({ ...f, url: (await linkFor(path.join(dir, f.path))).url })));
      return JSON.stringify({
        ok: true,
        folder: dir,
        folderUrl: folder.url,
        entries,
        ...(files.length >= LIST_LIMIT ? { truncated: true } : {}),
        ...(folder.note ? { note: folder.note } : {}),
      });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

/** The tools, for wiring outside the plugin (every chat, the coding bridge). */
export function createDeliverablesTools(options: { write?: boolean } = {}): Tool[] {
  return options.write === false ? [deliverableListTool] : [deliverablePublishTool, deliverableListTool];
}

export function createDeliverablesPlugin(): NativePlugin {
  return {
    name: 'deliverables',
    version: '0.1.0',
    description:
      'Publish files for the user (HTML, PDF, markdown, images) and get browser links the server serves. ' +
      'Tools: deliverable_publish, deliverable_list.',
    abilities: {
      [DELIVERABLES_WRITE_ABILITY]: [DELIVERABLE_PUBLISH_TOOL_NAME, DELIVERABLE_LIST_TOOL_NAME],
      [DELIVERABLES_READ_ABILITY]: [DELIVERABLE_LIST_TOOL_NAME],
    },
    tools: createDeliverablesTools(),
  };
}
