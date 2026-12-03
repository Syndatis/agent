import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import rehypePrism from 'rehype-prism-plus';
import remarkGfm from 'remark-gfm';

import { useDeliverableSort } from '../hooks/useDeliverableSort';
import {
  DELIVERABLES_DIR,
  deliverableUrl,
  getDeliverableLink,
  listDeliverables,
  listProjectFiles,
  projectFileObjectUrl,
  readProjectFile,
  type DeliverablesList,
  type ProjectFileEntry,
  type ProjectReadResult,
} from '../lib/api';
import { relativeTime } from '../lib/dashboard-format';
import { arrangeDeliverables, noMatchesText } from '../lib/deliverable-sort';
import { saveFromLink } from '../lib/download';
import { errorText } from '../lib/error-text';
import { layoutStorage } from '../lib/layout-storage';
import { externalLinkClick, openExternal } from '../lib/open-external';

import DeliverableListControls from './DeliverableListControls';
import styles from './ProjectFolderView.module.css';

import 'prismjs/themes/prism.css';

export interface ProjectFolderViewProps {
  /** Absolute path of the chat's project directory (the tree root). */
  root: string;
  /** Session whose server-owned project root scopes every request. */
  sessionId: string;
  /** Deliverables mode, when the parent controls it; otherwise the last choice made here. */
  deliverablesOnly?: boolean;
  onDeliverablesOnlyChange?: (on: boolean) => void;
}

interface DirNodeProps {
  entry: ProjectFileEntry;
  depth: number;
  sessionId: string;
  selectedPath: string | null;
  onSelectFile: (entry: ProjectFileEntry) => void;
  /** Bumped by Refresh: an open folder lists its files again, a closed one on its next opening. */
  generation: number;
}

/**
 * One directory row that lazily loads its children on first expand.
 * Files render as selectable leaves. Kept intentionally simple — a
 * self-contained recursive component rather than a flattened virtual
 * list, since project trees the user browses in a side panel are small.
 */
const DirNode: React.FC<DirNodeProps> = ({ entry, depth, sessionId, selectedPath, onSelectFile, generation }) => {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<ProjectFileEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listProjectFiles(entry.path, sessionId);
      if (seq === loadSeq.current) setChildren(res.entries);
    } catch (err) {
      if (seq === loadSeq.current) setError(errorText(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [entry.path, sessionId]);

  const toggle = useCallback(() => {
    const next = !open;
    setOpen(next);
    if (next && children === null) void load();
  }, [open, children, load]);

  // What was listed before a Refresh is stale.
  const seenGeneration = useRef(generation);
  useEffect(() => {
    if (seenGeneration.current === generation) return;
    seenGeneration.current = generation;
    if (open) void load();
    else setChildren(null);
  }, [generation, load, open]);

  return (
    <div>
      <button
        type="button"
        className={styles.row}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={toggle}
      >
        <span className={styles.caret}>{open ? '▾' : '▸'}</span>
        <span className={styles.icon}>📁</span>
        <span className={styles.name}>{entry.name}</span>
      </button>
      {open && (
        <div>
          {loading && <div className={styles.hint} style={{ paddingLeft: 8 + (depth + 1) * 14 }}>Loading…</div>}
          {error && <div className={styles.error} style={{ paddingLeft: 8 + (depth + 1) * 14 }}>{error}</div>}
          {children?.map((c) =>
            c.type === 'dir' ? (
              <DirNode
                key={c.path}
                entry={c}
                depth={depth + 1}
                sessionId={sessionId}
                selectedPath={selectedPath}
                onSelectFile={onSelectFile}
                generation={generation}
              />
            ) : (
              <button
                key={c.path}
                type="button"
                className={`${styles.row} ${selectedPath === c.path ? styles.selected : ''}`}
                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
                onClick={() => onSelectFile(c)}
              >
                <span className={styles.caret} />
                <span className={styles.icon}>📄</span>
                <span className={styles.name}>{c.name}</span>
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
};

type PreviewKind = 'html' | 'pdf' | 'markdown' | 'other';

export function previewKind(name: string): PreviewKind {
  const ext = name.toLowerCase().match(/\.[^./\\]+$/)?.[0] ?? '';
  if (ext === '.html' || ext === '.htm' || ext === '.xhtml') return 'html';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  return 'other';
}

/** Is `p` inside some working directory's deliverables folder? */
export function isDeliverablePath(p: string): boolean {
  return `/${p.replace(/\\/g, '/')}`.includes(`/${DELIVERABLES_DIR}/`);
}

/**
 * A deliverable link as framed or opened: the server runs a page's scripts
 * unless the link carries `?scripts=0`.
 */
function linkWithScripts(url: string, on: boolean): string {
  return on ? url : `${url}${url.includes('?') ? '&' : '?'}scripts=0`;
}

/**
 * May a previewed deliverable's image be shown? Only one from the same
 * deliverables folder (or inline data): the preview fetches it on its own,
 * and an agent-written page must not make the app fetch anywhere else.
 */
export function deliverableImageAllowed(resolved: string, link: string): boolean {
  if (/^data:image\//i.test(resolved)) return true;
  try {
    const base = new URL(link);
    const url = new URL(resolved);
    const folder = /^\/api\/deliverables\/[^/]+\/[^/]+\//.exec(base.pathname)?.[0];
    return !!folder && url.origin === base.origin && url.pathname.startsWith(folder) && !url.pathname.includes('/../');
  } catch {
    return false;
  }
}

/** A rendered HTML page or PDF: its source (a deliverable link, or an object URL of the raw bytes). */
interface FramePreview {
  src: string;
  pdf: boolean;
  /** An object URL this view owns and must revoke. */
  objectUrl: boolean;
}

const DELIVERABLES_ONLY_KEY = 'syndatis.projectFolder.deliverablesOnly';

export function htmlPreviewTab(src: string, allowScripts: boolean): Blob {
  const safeSrc = src.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!);
  return new Blob([`<!doctype html><html><head><meta charset="utf-8"><title>File preview</title>` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src blob:; img-src https: data: blob:; style-src https: 'unsafe-inline'; font-src https: data:; script-src ${allowScripts ? "https: 'unsafe-inline' 'unsafe-eval'" : "'none'"}; base-uri 'none'">` +
    `<style>html,body,iframe{margin:0;width:100%;height:100%;border:0}iframe{display:block}</style></head>` +
    `<body><iframe title="File preview" src="${safeSrc}" sandbox="${allowScripts ? 'allow-scripts ' : ''}allow-downloads" referrerpolicy="no-referrer"></iframe></body></html>`],
  { type: 'text/html' });
}

export function readDeliverablesOnly(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DELIVERABLES_ONLY_KEY) === '1';
  } catch {
    return false;
  }
}

/** Remember the folder view's mode for the next one opened. */
export function writeDeliverablesOnly(on: boolean): void {
  try {
    localStorage.setItem(DELIVERABLES_ONLY_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable: the choice lasts this view */
  }
}

/**
 * Render a loaded file: HTML in a sandboxed frame (a deliverable's scripts
 * on, a plain project file's off, until the user flips them), PDF in the browser's viewer, markdown rendered, other
 * text with Prism, images inline.
 */
function FileContent({
  content,
  frame,
  fileLoading,
  fileError,
  name,
  link,
  allowScripts,
}: {
  content: ProjectReadResult | null;
  frame: FramePreview | null;
  fileLoading: boolean;
  fileError: string | null;
  name: string;
  link: string | null;
  allowScripts: boolean;
}) {
  if (fileLoading) return <div className={styles.hint}>Loading…</div>;
  if (fileError) return <div className={styles.error}>{fileError}</div>;
  if (frame) {
    if (frame.pdf) {
      return <iframe className={styles.frame} src={frame.src} title={name} />;
    }
    // No allow-same-origin: the page gets an opaque origin, so even with its
    // scripts on it cannot reach this app's storage or the API.
    const src = frame.objectUrl ? frame.src : linkWithScripts(frame.src, allowScripts);
    return (
      <iframe
        key={`${src}|${allowScripts ? 1 : 0}`}
        className={styles.frame}
        src={src}
        title={name}
        sandbox={allowScripts ? 'allow-scripts allow-downloads' : 'allow-downloads'}
        referrerPolicy="no-referrer"
      />
    );
  }
  if (content?.kind === 'text' && previewKind(name) === 'markdown') {
    return (
      <div className={styles.markdown}>
        <Markdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[[rehypePrism, { ignoreMissing: true }]]}
          components={{
            // A deliverable's images resolve against its link, and only its
            // own folder's are shown; a plain project file has no URL to
            // resolve them against.
            img: ({ src, alt }) => {
              if (!link || typeof src !== 'string' || !src) return null;
              let resolved: string;
              try {
                resolved = new URL(src, link).href;
              } catch {
                return null;
              }
              if (!deliverableImageAllowed(resolved, link)) return null;
              return <img className={styles.image} src={resolved} alt={alt ?? ''} />;
            },
            a: ({ href, children }) => {
              let resolved = href;
              try {
                if (href && link) resolved = new URL(href, link).href;
              } catch {
                /* keep it as written */
              }
              return (
                <a href={resolved} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick}>
                  {children}
                </a>
              );
            },
          }}
        >
          {content.content}
        </Markdown>
      </div>
    );
  }
  if (content?.kind === 'text') {
    return (
      <Markdown
        rehypePlugins={[[rehypePrism, { ignoreMissing: true }]]}
        components={{ img: () => null }}
      >
        {`\`\`\`${content.language}\n${content.content}\n\`\`\``}
      </Markdown>
    );
  }
  if (content?.kind === 'image') {
    return <img className={styles.image} src={content.dataUrl} alt={name} />;
  }
  if (content?.kind === 'unsupported') {
    return (
      <div className={styles.hint}>
        {content.reason === 'too-large'
          ? `File too large to preview (${content.size.toLocaleString()} bytes).`
          : 'Binary file — no preview available.'}
      </div>
    );
  }
  return null;
}

/**
 * Collapsible project-folder browser shown beside the chat. Lists files
 * in the chat's project directory and previews them (see FileContent).
 * Reads are scoped server-side to the session's project root. The
 * Deliverables mode lists what runs published for the user, each with a
 * link that opens in a browser without signing in.
 */
const ProjectFolderView: React.FC<ProjectFolderViewProps> = ({ root, sessionId, deliverablesOnly: controlled, onDeliverablesOnlyChange }) => {
  const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
  const [rootError, setRootError] = useState<string | null>(null);
  const [rootLoading, setRootLoading] = useState(false);
  const [selected, setSelected] = useState<ProjectFileEntry | null>(null);
  const [content, setContent] = useState<ProjectReadResult | null>(null);
  const [frame, setFrame] = useState<FramePreview | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [allowScripts, setAllowScripts] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [poppedOut, setPoppedOut] = useState(false);
  const [ownDeliverablesOnly, setDeliverablesOnly] = useState(readDeliverablesOnly);
  const deliverablesOnly = controlled ?? ownDeliverablesOnly;
  const [deliverables, setDeliverables] = useState<DeliverablesList | null>(null);
  const [folderLink, setFolderLink] = useState<string | null>(null);
  const [deliverableSort, setDeliverableSort] = useDeliverableSort('folder');
  const [deliverableQuery, setDeliverableQuery] = useState('');
  // Bumped by Refresh, so the folders already listed list again.
  const [generation, setGeneration] = useState(0);
  // The latest openFile call; an older one finishing late must not win.
  const openSeq = useRef(0);
  const rootSeq = useRef(0);
  const previewTabs = useRef<string[]>([]);

  // Persisted split between the file tree and the inline file viewer.
  const { defaultLayout: splitLayout, onLayoutChanged: onSplitLayoutChanged } = useDefaultLayout({
    id: 'syndatis.projectFolderSplit',
    storage: layoutStorage,
  });

  const loadRoot = useCallback(async () => {
    const seq = ++rootSeq.current;
    setRootLoading(true);
    setRootError(null);
    try {
      if (deliverablesOnly) {
        const res = await listDeliverables(sessionId);
        const url = await deliverableUrl(res.folderHref);
        if (seq !== rootSeq.current) return;
        setDeliverables(res);
        setFolderLink(url);
      } else {
        const res = await listProjectFiles(root, sessionId);
        if (seq !== rootSeq.current) return;
        setEntries(res.entries);
      }
    } catch (err) {
      if (seq === rootSeq.current) setRootError(errorText(err));
    } finally {
      if (seq === rootSeq.current) setRootLoading(false);
    }
  }, [root, sessionId, deliverablesOnly]);

  useEffect(() => {
    void loadRoot();
  }, [loadRoot]);

  useEffect(() => {
    openSeq.current++;
    setSelected(null);
    setContent(null);
    setFrame(null);
    setLink(null);
    setEntries([]);
    setDeliverables(null);
    setFolderLink(null);
    setDeliverableQuery('');
    setPoppedOut(false);
  }, [root, sessionId]);

  useEffect(() => () => {
    openSeq.current++;
    rootSeq.current++;
    previewTabs.current.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  // An object URL lives as long as the preview showing it.
  useEffect(() => () => {
    if (frame?.objectUrl) URL.revokeObjectURL(frame.src);
  }, [frame]);

  const toggleDeliverablesOnly = useCallback(() => {
    const next = !deliverablesOnly;
    writeDeliverablesOnly(next);
    if (onDeliverablesOnlyChange) onDeliverablesOnlyChange(next);
    else setDeliverablesOnly(next);
  }, [deliverablesOnly, onDeliverablesOnlyChange]);

  const openFile = useCallback(
    async (entry: ProjectFileEntry, knownHref?: string) => {
      const seq = ++openSeq.current;
      const current = () => seq === openSeq.current;
      setSelected(entry);
      setContent(null);
      setFrame(null);
      setLink(null);
      setAllowScripts(false);
      setCopied(false);
      setFileLoading(true);
      setFileError(null);
      try {
        let url: string | null = null;
        if (knownHref) url = await deliverableUrl(knownHref);
        else if (isDeliverablePath(entry.path)) {
          const found = await getDeliverableLink(sessionId, entry.path).catch(() => null);
          if (found) url = await deliverableUrl(found.href);
        }
        if (!current()) return;
        setLink(url);
        // A deliverable runs its scripts, as its link does in any browser; a
        // plain project file's bytes stay inert until the user asks.
        setAllowScripts(url !== null);
        const kind = previewKind(entry.name);
        if (kind === 'html' || kind === 'pdf') {
          const src = url ?? await projectFileObjectUrl(entry.path, sessionId, kind);
          if (!current()) {
            if (!url) URL.revokeObjectURL(src);
            return;
          }
          setFrame({ src, pdf: kind === 'pdf', objectUrl: !url });
        } else {
          const res = await readProjectFile(entry.path, sessionId);
          if (current()) setContent(res);
        }
      } catch (err) {
        if (current()) setFileError(errorText(err));
      } finally {
        if (current()) setFileLoading(false);
      }
    },
    [sessionId],
  );

  const closeFile = useCallback(() => {
    openSeq.current++;
    setSelected(null);
    setContent(null);
    setFrame(null);
    setLink(null);
  }, []);

  const openInNewTab = useCallback(() => {
    if (frame?.objectUrl && !frame.pdf) {
      const wrapper = URL.createObjectURL(htmlPreviewTab(frame.src, allowScripts));
      previewTabs.current.push(wrapper);
      window.open(wrapper, '_blank', 'noopener,noreferrer');
      return;
    }
    // A link opens outside the app (the Android app has no second window);
    // an object URL exists only in this page, so it opens here.
    if (link) void openExternal(frame && !frame.pdf ? linkWithScripts(link, allowScripts) : link);
    else if (frame) window.open(frame.src, '_blank', 'noopener,noreferrer');
  }, [link, frame, allowScripts]);

  const downloadFile = useCallback(async () => {
    if (!link || !selected) return;
    try {
      await saveFromLink(link, selected.name);
    } catch (err) {
      setFileError(errorText(err));
    }
  }, [link, selected]);

  const copyLink = useCallback(async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setFileError('Could not copy to the clipboard.');
    }
  }, [link]);

  // `modified` (a deliverable's) shows beside the name; the name alone is the row's accessible name.
  const fileRow = (e: ProjectFileEntry, depth: number, label = e.name, href?: string, modified?: string) => (
    <button
      key={e.path}
      type="button"
      className={`${styles.row} ${selected?.path === e.path ? styles.selected : ''}`}
      style={{ paddingLeft: 8 + depth * 14 }}
      onClick={() => void openFile(e, href)}
    >
      <span className={styles.caret} />
      <span className={styles.icon}>📄</span>
      <span className={styles.name} title={label}>{label}</span>
      {modified && (
        <time className={styles.when} dateTime={modified} title={new Date(modified).toLocaleString()} aria-hidden="true">
          {relativeTime(modified)}
        </time>
      )}
    </button>
  );

  const deliverableEntries = deliverables?.entries;
  const arrangedDeliverables = useMemo(
    () => arrangeDeliverables(deliverableEntries ?? [], { sort: deliverableSort, query: deliverableQuery }),
    [deliverableEntries, deliverableSort, deliverableQuery],
  );

  const tree = deliverablesOnly ? (
    <div className={styles.tree}>
      {rootLoading && <div className={styles.hint}>Loading…</div>}
      {rootError && <div className={styles.error}>{rootError}</div>}
      {!rootLoading && !rootError && deliverables && deliverables.entries.length === 0 && (
        <div className={styles.hint}>
          No deliverables yet. Files shared by your agents will appear here.
        </div>
      )}
      {deliverables && (deliverables.entries.length > 1 || deliverableQuery.trim() !== '') && (
        <DeliverableListControls
          className={styles.deliverableControls}
          sort={deliverableSort}
          onSortChange={setDeliverableSort}
          query={deliverableQuery}
          onQueryChange={setDeliverableQuery}
          shown={arrangedDeliverables.length}
          total={deliverables.entries.length}
        />
      )}
      {deliverables && deliverables.entries.length > 0 && arrangedDeliverables.length === 0 && (
        <div className={styles.hint}>{noMatchesText(deliverableQuery)}</div>
      )}
      {deliverables && arrangedDeliverables.map((d) =>
        fileRow(
          {
            name: d.path.split('/').pop() ?? d.path,
            path: `${deliverables.folder}/${d.path}`,
            type: 'file',
            size: d.size,
          },
          0,
          d.path,
          d.href,
          d.modified,
        ),
      )}
      {deliverables?.truncated && <div className={styles.hint}>Showing the first 500 files. Open the folder to browse all deliverables.</div>}
    </div>
  ) : (
    <div className={styles.tree}>
      {rootLoading && <div className={styles.hint}>Loading…</div>}
      {rootError && <div className={styles.error}>{rootError}</div>}
      {!rootLoading && !rootError && entries.length === 0 && (
        <div className={styles.hint}>Empty directory.</div>
      )}
      {entries.map((e) =>
        e.type === 'dir' ? (
          <DirNode
            key={e.path}
            entry={e}
            depth={0}
            sessionId={sessionId}
            selectedPath={selected?.path ?? null}
            onSelectFile={(f) => void openFile(f)}
            generation={generation}
          />
        ) : (
          fileRow(e, 0)
        ),
      )}
    </div>
  );

  const isHtml = frame !== null && !frame.pdf;
  const actions = selected && (
    <>
      {isHtml && (
        <button
          type="button"
          className={`${styles.refresh} ${allowScripts ? styles.toggleOn : ''}`}
          onClick={() => setAllowScripts((on) => !on)}
          aria-pressed={allowScripts}
          title={allowScripts
            ? "Scripts on (the page still runs sandboxed, apart from this app). Click to turn them off"
            : "Scripts off. Click to run the page's scripts, sandboxed"}
        >
          ⚡
        </button>
      )}
      {(link || frame) && (
        <button type="button" className={styles.refresh} onClick={openInNewTab} title="Open in a new tab">
          ↗
        </button>
      )}
      {link && (
        <button type="button" className={styles.refresh} onClick={() => void downloadFile()} title="Download">
          ⬇
        </button>
      )}
      {link && (
        <button type="button" className={styles.refresh} onClick={() => void copyLink()} title="Copy link (opens without signing in)">
          {copied ? '✓' : '🔗'}
        </button>
      )}
    </>
  );

  const viewer = selected && (
    <div className={styles.viewer}>
      <div className={styles.viewerHeader}>
        <span className={styles.viewerName} title={selected.path}>{selected.name}</span>
        <div className={styles.viewerActions}>
          {actions}
          <button
            type="button"
            className={styles.refresh}
            onClick={() => setPoppedOut(true)}
            title="Open in a larger popup"
          >
            ⧉
          </button>
          <button type="button" className={styles.refresh} onClick={closeFile} title="Close file">
            ✕
          </button>
        </div>
      </div>
      <div className={`${styles.viewerBody} ${frame ? styles.viewerBodyFrame : ''}`}>
        {isHtml && allowScripts && <div className={styles.hint}>Scripts are running in an isolated preview.</div>}
        <FileContent
          content={content}
          frame={frame}
          fileLoading={fileLoading}
          fileError={fileError}
          name={selected.name}
          link={link}
          allowScripts={allowScripts}
        />
      </div>
    </div>
  );

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <span className={styles.headerTitle} title={deliverablesOnly ? deliverables?.folder : root}>
          {deliverablesOnly ? 'Deliverables' : 'Project files'}
        </span>
        <div className={styles.viewerActions}>
          {deliverablesOnly && folderLink && (
            <button
              type="button"
              className={styles.refresh}
              onClick={() => void openExternal(folderLink)}
              title="Open the deliverables folder in a new tab"
            >
              ↗
            </button>
          )}
          <button
            type="button"
            className={`${styles.refresh} ${deliverablesOnly ? styles.toggleOn : ''}`}
            onClick={toggleDeliverablesOnly}
            aria-pressed={deliverablesOnly}
            title={deliverablesOnly ? 'Show all project files' : 'Show only deliverables (files published for you)'}
          >
            📦
          </button>
          <button type="button" className={styles.refresh} onClick={() => { setGeneration((g) => g + 1); void loadRoot(); }} title="Refresh">
            ↻
          </button>
        </div>
      </div>

      {selected ? (
        // Resizable split: file tree above, file viewer below.
        <Group
          orientation="vertical"
          className={styles.split}
          defaultLayout={splitLayout}
          onLayoutChanged={onSplitLayoutChanged}
        >
          <Panel id="folderTree" defaultSize={45} minSize={15} className={styles.splitPanel}>
            {tree}
          </Panel>
          <Separator className={styles.splitHandle} />
          <Panel id="folderViewer" defaultSize={55} minSize={20} className={styles.splitPanel}>
            {viewer}
          </Panel>
        </Group>
      ) : (
        tree
      )}

      {poppedOut && selected && (
        <div className={styles.popBackdrop} onClick={() => setPoppedOut(false)}>
          <div className={styles.popModal} onClick={(e) => e.stopPropagation()} role="dialog">
            <div className={styles.popHeader}>
              <span className={styles.viewerName} title={selected.path}>{selected.name}</span>
              <div className={styles.viewerActions}>
                {actions}
                <button type="button" className={styles.refresh} onClick={() => setPoppedOut(false)} title="Close">
                  ✕
                </button>
              </div>
            </div>
            <div className={`${styles.popBody} ${frame ? styles.viewerBodyFrame : ''}`}>
              <FileContent
                content={content}
                frame={frame}
                fileLoading={fileLoading}
                fileError={fileError}
                name={selected.name}
                link={link}
                allowScripts={allowScripts}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ProjectFolderView;
