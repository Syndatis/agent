import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { isWithin } from '@syndatis-agent/core/services';
import type { Request, Response } from 'express';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';

/**
 * Serving a project file's own bytes to a browser: an HTML report rendered,
 * a PDF in the browser's viewer, a markdown file as a page.
 *
 * Agent-written HTML is untrusted and is served from the API's own origin,
 * so every rendered type except PDF goes out under a CSP `sandbox`: the
 * document gets an opaque origin, cannot read the app's cookies or storage,
 * and (CORS admits no `null` origin) cannot call the API. Scripts are off
 * unless the caller asks for them, and even then the origin stays opaque.
 * PDF is the exception because Chromium refuses to run its viewer in a
 * sandboxed document; `nosniff` keeps it from being read as anything else.
 *
 * The project-file, deliverable and artifact routes share the confinement
 * here: a requested path is resolved to its real path and must stay inside
 * the root it was asked under.
 */

/** Expand a leading `~` and resolve to an absolute, normalized path. */
export function resolveAbs(p: string): string {
  const expanded = p.startsWith('~')
    ? path.join(os.homedir(), p.slice(1))
    : p;
  return path.resolve(expanded);
}

/**
 * The real path of `requestedPath` (absolute, `~`-relative, or relative to
 * `root`) when it lies inside `root`, else null. Throws ENOENT when it does
 * not exist.
 */
export async function resolveExistingWithin(root: string, requestedPath: string): Promise<string | null> {
  const target = await fs.realpath(path.isAbsolute(requestedPath) || requestedPath.startsWith('~')
    ? resolveAbs(requestedPath)
    : path.resolve(root, requestedPath));
  return isWithin(root, target) ? target : null;
}

export function isNotFound(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || (err as { status?: unknown } | null)?.status === 404;
}

/** Extension → content type for raw serving. Text types carry a charset. */
const RAW_MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.jsonl': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8', '.toml': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
  '.wasm': 'application/wasm',
};

/** Source text browsers would otherwise download: shown as plain text instead. */
const SHOW_AS_TEXT = new Set(['.ts', '.tsx', '.jsx', '.py', '.rs', '.go', '.c', '.h', '.cpp', '.hpp', '.sh', '.sql', '.ini', '.env']);

export const MAX_RAW_FILE_BYTES = 50 * 1024 * 1024;

export function rawContentType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return RAW_MIME_BY_EXT[ext] ?? (SHOW_AS_TEXT.has(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
}

export function isMarkdownFile(file: string): boolean {
  return ['.md', '.markdown'].includes(path.extname(file).toLowerCase());
}

export interface RawServeOptions {
  /** Let an HTML document run scripts (still sandboxed to an opaque origin). */
  scripts?: boolean;
  /** `attachment` disposition instead of `inline`. */
  download?: boolean;
  /** Serve a markdown file as a rendered HTML page. */
  renderMarkdown?: boolean;
  /**
   * Where the document's scripts may fetch from (CSP `connect-src`); without
   * it they may fetch nothing. Artifacts name their own base URL here.
   */
  connectSrc?: string;
}

/** A host a CSP source may name: a DNS name or IPv4 address with an optional port. A header that is anything else is never written into a policy. */
export const CSP_HOST = /^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;

/**
 * The CSP for a served document. `'self'` is listed beside the request's own
 * origin because a sandboxed document's origin is opaque, and browsers differ
 * on whether `'self'` still names the URL it was loaded from.
 */
export function rawContentSecurityPolicy(req: Request, contentType: string, scripts: boolean, connectSrc?: string): string | undefined {
  if (contentType.startsWith('application/pdf')) return undefined;
  const host = req.get('host');
  const origin = host && CSP_HOST.test(host) ? ` ${req.protocol}://${host}` : '';
  const src = `'self'${origin}`;
  return [
    scripts ? 'sandbox allow-scripts allow-downloads' : 'sandbox allow-downloads',
    "default-src 'none'",
    `img-src ${src} https: data: blob:`,
    `media-src ${src} https: data: blob:`,
    `style-src ${src} https: 'unsafe-inline'`,
    `font-src ${src} https: data:`,
    scripts ? `script-src ${src} https: 'unsafe-inline' 'unsafe-eval'` : "script-src 'none'",
    ...(connectSrc ? [`connect-src ${connectSrc}`] : []),
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

function contentDisposition(file: string, download: boolean): string {
  const name = path.basename(file);
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function setCommonHeaders(req: Request, res: Response, file: string, contentType: string, options: RawServeOptions): void {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', contentDisposition(file, options.download === true));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Files change while a run is going: always revalidate (ETag / Last-Modified).
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const csp = rawContentSecurityPolicy(req, contentType, options.scripts === true, options.connectSrc);
  if (csp) res.setHeader('Content-Security-Policy', csp);
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const PAGE_STYLE = `
body{font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:52rem;margin:2rem auto;padding:0 1.25rem;color:#1f2328;background:#fff}
pre,code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em}
pre{background:#f6f8fa;padding:.8rem 1rem;overflow:auto;border-radius:6px}
code{background:#f6f8fa;padding:.1em .3em;border-radius:4px}pre code{background:none;padding:0}
table{border-collapse:collapse}th,td{border:1px solid #d0d7de;padding:.3rem .6rem}
img{max-width:100%}blockquote{margin:0;padding:0 1rem;color:#59636e;border-left:.25rem solid #d0d7de}
a{color:#0969da}ul.listing{list-style:none;padding:0}ul.listing li{padding:.15rem 0}
.meta{color:#59636e;font-size:.85em}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}pre,code{background:#161b22}
th,td{border-color:#30363d}a{color:#4493f8}blockquote{color:#9198a1;border-color:#30363d}.meta{color:#9198a1}}`;

export function htmlPage(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body>${body}</body></html>`;
}

/**
 * Markdown → a standalone page. micromark escapes raw HTML unless told
 * otherwise, and the page goes out under the sandbox CSP regardless.
 */
export function renderMarkdownPage(title: string, markdown: string): string {
  const body = micromark(markdown, { extensions: [gfm()], htmlExtensions: [gfmHtml()] });
  return htmlPage(title, body);
}

/** A directory as a page of links (relative, so they keep any path token). */
export function directoryPage(title: string, entries: Array<{ name: string; type: 'dir' | 'file'; size?: number }>): string {
  const items = entries.map((e) => {
    const href = encodeURIComponent(e.name) + (e.type === 'dir' ? '/' : '');
    const label = escapeHtml(e.name) + (e.type === 'dir' ? '/' : '');
    const size = e.type === 'file' && e.size !== undefined ? ` <span class="meta">${e.size.toLocaleString('en')} B</span>` : '';
    return `<li><a href="${href}">${label}</a>${size}</li>`;
  });
  const body = `<h1>${escapeHtml(title)}</h1>` +
    (items.length ? `<ul class="listing">${items.join('')}</ul>` : '<p class="meta">Nothing here yet.</p>');
  return htmlPage(title, body);
}

/** Send a page this module generated, under the same headers as a file. */
export function sendGeneratedPage(req: Request, res: Response, name: string, html: string, options: Pick<RawServeOptions, 'scripts' | 'connectSrc'> = {}): void {
  setCommonHeaders(req, res, name, 'text/html; charset=utf-8', options);
  res.status(200).send(html);
}

/**
 * Stream `file` (an absolute, already-confined real path) with its content
 * type, inline. Range requests are honoured, so a PDF viewer can seek.
 */
export async function sendRawFile(req: Request, res: Response, file: string, options: RawServeOptions = {}): Promise<void> {
  const stat = await fs.stat(file);
  if (!stat.isFile()) {
    res.status(400).json({ error: 'Path is not a regular file.' });
    return;
  }
  if (stat.size > MAX_RAW_FILE_BYTES) {
    res.status(413).json({ error: 'File exceeds the 50 MB viewing limit.', size: stat.size });
    return;
  }
  if (options.renderMarkdown && !options.download && isMarkdownFile(file)) {
    const text = await fs.readFile(file, 'utf-8');
    sendGeneratedPage(req, res, `${path.basename(file)}.html`, renderMarkdownPage(path.basename(file), text), { connectSrc: options.connectSrc });
    return;
  }
  const contentType = rawContentType(file);
  const isHtml = contentType.startsWith('text/html') || contentType.startsWith('application/xhtml');
  setCommonHeaders(req, res, file, contentType, { ...options, scripts: options.scripts === true && isHtml });
  await new Promise<void>((resolve, reject) => {
    // `{ root }` keeps Express 5 from refusing a path with a dot segment
    // (`.synagent/…`): only the file name is checked, and dotfiles are allowed.
    res.sendFile(path.basename(file), { root: path.dirname(file), dotfiles: 'allow', acceptRanges: true }, (err) => {
      if (err && !res.headersSent) reject(err);
      else resolve();
    });
  });
}

/** Whether a token link's path segments could step outside its folder or name a path of their own. */
export function hasBadSegment(segments: string[]): boolean {
  return segments.some((s) => s === '..' || s === '.' || s.includes('\0') || s.includes('/') || s.includes('\\'));
}

/** The same URL with a trailing slash: relative links on a folder's page resolve against it. */
export function redirectWithSlash(req: Request, res: Response): void {
  const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  res.redirect(301, `${req.baseUrl}${req.path}/${query}`);
}

export interface ConfinedServeOptions {
  /** What a refusal says the path is outside of (`the deliverables folder`). */
  what: string;
  /** The listing's title at the root; a subfolder's adds its path. */
  title: string;
  /** How every file and generated page goes out. */
  serve: Pick<RawServeOptions, 'scripts' | 'connectSrc'>;
  /** Entries a listing leaves out. */
  hide?: (name: string) => boolean;
}

/**
 * Serve `rest` (path segments, already checked with `hasBadSegment`) inside
 * `root`, the folder a token link opens: a file as itself, a folder as its
 * index.html or else a listing. A root that does not exist yet lists as
 * empty. A missing path below it throws ENOENT, for the caller to answer 404.
 */
export async function serveConfinedPath(req: Request, res: Response, root: string, rest: string[], options: ConfinedServeOptions): Promise<void> {
  const { serve } = options;
  const title = rest.length ? `${options.title} / ${rest.join('/')}` : options.title;
  if (!rest.length && !(await fs.stat(root).catch(() => null))) {
    sendGeneratedPage(req, res, 'index.html', directoryPage(title, []), { connectSrc: serve.connectSrc });
    return;
  }
  const target = rest.length ? await resolveExistingWithin(root, path.join(root, ...rest)) : root;
  if (!target || !isWithin(root, target)) {
    res.status(403).json({ error: `Path is outside ${options.what}.` });
    return;
  }
  const stat = await fs.stat(target);
  if (stat.isDirectory()) {
    if (!req.path.endsWith('/')) {
      redirectWithSlash(req, res);
      return;
    }
    const index = await resolveExistingWithin(root, path.join(target, 'index.html')).catch((err) => {
      if (isNotFound(err)) return undefined;
      throw err;
    });
    if (index === null) {
      res.status(403).json({ error: `Index is outside ${options.what}.` });
      return;
    }
    if (index && await fs.stat(index).then((s) => s.isFile(), () => false)) {
      await sendRawFile(req, res, index, serve);
      return;
    }
    const dirents = await fs.readdir(target, { withFileTypes: true });
    const entries = await Promise.all(dirents
      .filter((d) => (d.isDirectory() || d.isFile()) && !options.hide?.(d.name))
      .map(async (d) => ({
        name: d.name,
        type: d.isDirectory() ? 'dir' as const : 'file' as const,
        size: d.isFile() ? (await fs.stat(path.join(target, d.name)).catch(() => null))?.size : undefined,
      })));
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    sendGeneratedPage(req, res, 'index.html', directoryPage(title, entries), { connectSrc: serve.connectSrc });
    return;
  }
  if (!stat.isFile()) {
    res.status(400).json({ error: 'Path is not a regular file.' });
    return;
  }
  await sendRawFile(req, res, target, {
    ...serve,
    download: req.query.download === '1',
    renderMarkdown: req.query.raw !== '1',
  });
}
