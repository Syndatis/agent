import React, { useCallback, useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import rehypePrism from 'rehype-prism-plus';

import {
  listProjectFiles,
  readProjectFile,
  type ProjectFileEntry,
  type ProjectReadResult,
} from '../lib/api';

import styles from './ProjectFolderView.module.css';

import 'prismjs/themes/prism.css';

export interface ProjectFolderViewProps {
  /** Absolute path of the chat's project directory (the tree root). */
  root: string;
  /** Session whose server-owned project root scopes every request. */
  sessionId: string;
}

interface DirNodeProps {
  entry: ProjectFileEntry;
  depth: number;
  root: string;
  sessionId: string;
  selectedPath: string | null;
  onSelectFile: (entry: ProjectFileEntry) => void;
}

/**
 * One directory row that lazily loads its children on first expand.
 * Files render as selectable leaves. Kept intentionally simple — a
 * self-contained recursive component rather than a flattened virtual
 * list, since project trees the user browses in a side panel are small.
 */
const DirNode: React.FC<DirNodeProps> = ({ entry, depth, root, sessionId, selectedPath, onSelectFile }) => {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<ProjectFileEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = useCallback(async () => {
    const next = !open;
    setOpen(next);
    if (next && children === null) {
      setLoading(true);
      setError(null);
      try {
        const res = await listProjectFiles(entry.path, sessionId);
        setChildren(res.entries);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    }
  }, [open, children, entry.path, sessionId]);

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
                root={root}
                sessionId={sessionId}
                selectedPath={selectedPath}
                onSelectFile={onSelectFile}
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

/**
 * Collapsible project-folder browser shown beside the chat. Lists files
 * in the chat's project directory; opens text files with Prism syntax
 * highlighting and images inline. Reads are scoped server-side to `root`.
 */
/** Render a loaded file's content (text with Prism, image, or a hint). */
function FileContent({
  content,
  fileLoading,
  fileError,
  name,
}: {
  content: ProjectReadResult | null;
  fileLoading: boolean;
  fileError: string | null;
  name: string;
}) {
  if (fileLoading) return <div className={styles.hint}>Loading…</div>;
  if (fileError) return <div className={styles.error}>{fileError}</div>;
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

const ProjectFolderView: React.FC<ProjectFolderViewProps> = ({ root, sessionId }) => {
  const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
  const [rootError, setRootError] = useState<string | null>(null);
  const [rootLoading, setRootLoading] = useState(false);
  const [selected, setSelected] = useState<ProjectFileEntry | null>(null);
  const [content, setContent] = useState<ProjectReadResult | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [poppedOut, setPoppedOut] = useState(false);

  // Persisted split between the file tree and the inline file viewer.
  const { defaultLayout: splitLayout, onLayoutChanged: onSplitLayoutChanged } = useDefaultLayout({
    id: 'syndatis.projectFolderSplit',
    storage: typeof localStorage !== 'undefined' ? localStorage : undefined,
  });

  const loadRoot = useCallback(async () => {
    setRootLoading(true);
    setRootError(null);
    try {
      const res = await listProjectFiles(root, sessionId);
      setEntries(res.entries);
    } catch (err) {
      setRootError(err instanceof Error ? err.message : String(err));
    } finally {
      setRootLoading(false);
    }
  }, [root, sessionId]);

  useEffect(() => {
    void loadRoot();
  }, [loadRoot]);

  const openFile = useCallback(
    async (entry: ProjectFileEntry) => {
      setSelected(entry);
      setContent(null);
      setFileLoading(true);
      setFileError(null);
      try {
        const res = await readProjectFile(entry.path, sessionId);
        setContent(res);
      } catch (err) {
        setFileError(err instanceof Error ? err.message : String(err));
      } finally {
        setFileLoading(false);
      }
    },
    [sessionId],
  );

  const tree = (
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
            root={root}
            sessionId={sessionId}
            selectedPath={selected?.path ?? null}
            onSelectFile={openFile}
          />
        ) : (
          <button
            key={e.path}
            type="button"
            className={`${styles.row} ${selected?.path === e.path ? styles.selected : ''}`}
            style={{ paddingLeft: 8 }}
            onClick={() => openFile(e)}
          >
            <span className={styles.caret} />
            <span className={styles.icon}>📄</span>
            <span className={styles.name}>{e.name}</span>
          </button>
        ),
      )}
    </div>
  );

  const viewer = selected && (
    <div className={styles.viewer}>
      <div className={styles.viewerHeader}>
        <span className={styles.viewerName} title={selected.path}>{selected.name}</span>
        <div className={styles.viewerActions}>
          <button
            type="button"
            className={styles.refresh}
            onClick={() => setPoppedOut(true)}
            title="Open in a larger popup"
          >
            ⧉
          </button>
          <button
            type="button"
            className={styles.refresh}
            onClick={() => {
              setSelected(null);
              setContent(null);
            }}
            title="Close file"
          >
            ✕
          </button>
        </div>
      </div>
      <div className={styles.viewerBody}>
        <FileContent content={content} fileLoading={fileLoading} fileError={fileError} name={selected.name} />
      </div>
    </div>
  );

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <span className={styles.headerTitle} title={root}>Project files</span>
        <button type="button" className={styles.refresh} onClick={() => void loadRoot()} title="Refresh">
          ↻
        </button>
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
              <button type="button" className={styles.refresh} onClick={() => setPoppedOut(false)} title="Close">
                ✕
              </button>
            </div>
            <div className={styles.popBody}>
              <FileContent content={content} fileLoading={fileLoading} fileError={fileError} name={selected.name} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ProjectFolderView;
