import React, { useCallback, useEffect, useRef, useState } from 'react';

import { listProjectFiles, type ProjectFileEntry } from '../lib/api';

import styles from './DirectoryPicker.module.css';
import ModalBackdrop from './ModalBackdrop';

export interface DirectoryPickerProps {
  value: string;
  onChange: (value: string) => void;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
}

/**
 * Directory selector: a text input showing an absolute path plus a
 * "Browse…" button that opens a server-backed directory browser modal.
 *
 * Server-backed (via /api/project-files/list) rather than a native OS
 * dialog so it works identically across the desktop, web, and Android
 * targets — none of which currently ship a Tauri dialog plugin. Used
 * both for chat project-directory selection and for workflow params of
 * type `projectDirectory`.
 */
const DirectoryPicker: React.FC<DirectoryPickerProps> = ({
  value,
  onChange,
  id,
  placeholder = '/path/to/project',
  disabled,
}) => {
  const [open, setOpen] = useState(false);

  return (
    <div className={styles.row}>
      <input
        id={id}
        className={styles.input}
        type="text"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        className={styles.browseBtn}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        Browse…
      </button>
      {open && (
        <BrowseModal
          initialPath={value || undefined}
          onCancel={() => setOpen(false)}
          onSelect={(picked) => {
            onChange(picked);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
};

interface BrowseModalProps {
  initialPath?: string;
  onSelect: (path: string) => void;
  onCancel: () => void;
}

const BrowseModal: React.FC<BrowseModalProps> = ({ initialPath, onSelect, onCancel }) => {
  const [cwd, setCwd] = useState<string>('');
  const [parent, setParent] = useState<string>('');
  const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Only the latest listing is shown: an earlier one answering last would
  // leave the header on one folder and "Select" picking another.
  const latestRequest = useRef(0);

  const load = useCallback(async (path?: string) => {
    const request = ++latestRequest.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listProjectFiles(path);
      if (request !== latestRequest.current) return;
      setCwd(res.path);
      setParent(res.parent);
      setEntries(res.entries);
    } catch (err) {
      if (request !== latestRequest.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(initialPath);
  }, [load, initialPath]);

  const dirs = entries.filter((e) => e.type === 'dir');

  return (
    <ModalBackdrop className={styles.backdrop} onDismiss={onCancel}>
      <div className={styles.modal}>
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>Select a directory</span>
          <code className={styles.cwd} title={cwd}>{cwd || '…'}</code>
        </div>
        {error && <div className={styles.error}>{error}</div>}
        <div className={styles.list}>
          {cwd && parent && parent !== cwd && (
            <button
              type="button"
              className={styles.entry}
              disabled={loading}
              onClick={() => void load(parent)}
            >
              <span className={styles.icon}>⬆</span>
              <span className={styles.entryName}>.. (parent)</span>
            </button>
          )}
          {loading ? (
            <div className={styles.empty}>Loading…</div>
          ) : dirs.length === 0 ? (
            <div className={styles.empty}>No subdirectories.</div>
          ) : (
            dirs.map((d) => (
              <button
                key={d.path}
                type="button"
                className={styles.entry}
                onClick={() => void load(d.path)}
              >
                <span className={styles.icon}>📁</span>
                <span className={styles.entryName}>{d.name}</span>
              </button>
            ))
          )}
        </div>
        <div className={styles.modalFooter}>
          <button type="button" className={styles.cancelBtn} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.selectBtn}
            disabled={!cwd || loading}
            onClick={() => onSelect(cwd)}
          >
            Select this folder
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};

export default DirectoryPicker;
