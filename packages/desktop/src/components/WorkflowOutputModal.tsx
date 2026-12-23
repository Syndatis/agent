/**
 * WorkflowOutputModal — displays the final output of a completed
 * workflow run. Distinct from PayloadModal because:
 *
 *  - Workflow outputs can span multiple named parameters (e.g. an
 *    internet-researcher run returns `summary`, `report`, `sources`).
 *    Showing them as one giant JSON blob would obscure the structure
 *    the workflow author declared via `outputParameters`.
 *  - Reports can be tens of thousands of characters of Markdown.
 *    Wrapping them in `<pre>` loses Markdown formatting; the modal
 *    body needs to handle large preformatted text without breaking
 *    layout (scrollable per-section).
 *  - "Copy to clipboard" is the dominant action — users want to grab
 *    the report and paste it somewhere else.
 *
 * Fallback: when `output` is null (the End state didn't declare
 * outputParams, or the agent never reached one), the raw stringified
 * stateParams blob is shown so the user can still see *something*.
 */

import React, { useState } from 'react';

import { prettyJson } from '../lib/format';

import styles from './WorkflowOutputModal.module.css';

interface WorkflowOutputModalProps {
  /**
   * Parsed declared-outputParams map keyed by name. Null when the
   * workflow didn't declare any (or the run ended before reaching an
   * End state with `outputParams`).
   */
  output: Record<string, unknown> | null;
  /**
   * The End state's `successMessage` after substitution. Rendered as
   * a one-line lede at the top of the modal when present.
   */
  successMessage: string | null;
  /**
   * The full JSON-stringified stateParams blob captured at terminal
   * time. Used as the body when `output` is null, and offered as
   * "Show raw" toggle when `output` is present (for the curious /
   * for debugging).
   */
  raw: string;
  onClose: () => void;
}

const stringify = (value: unknown): string => prettyJson(value);

const CopyButton: React.FC<{ text: string; label?: string }> = ({ text, label = 'Copy' }) => {
  const [said, setSaid] = useState('');
  const copy = async () => {
    // A page over plain HTTP on another machine has no clipboard at all.
    try {
      await navigator.clipboard.writeText(text);
      setSaid('Copied');
    } catch {
      setSaid('Could not copy');
    }
    window.setTimeout(() => setSaid(''), 1500);
  };
  return <button type="button" className={styles.copyButton} onClick={() => void copy()}>{said || label}</button>;
};

type WorkflowOutput = Omit<WorkflowOutputModalProps, 'onClose'>;

/** The success message plus every output as labelled sections; empty when the workflow declared none (raw is copied by itself). */
function copyAllText({ output, successMessage }: WorkflowOutput): string {
  const entries = Object.entries(output ?? {});
  if (entries.length === 0) return '';
  return [...(successMessage ? [successMessage] : []), ...entries.map(([k, v]) => `# ${k}\n\n${stringify(v)}`)].join('\n\n');
}

/** The buttons that go with {@link WorkflowOutputBody}; nothing for a run without declared outputs. */
export const WorkflowOutputActions: React.FC<{ output: WorkflowOutput; showRaw: boolean; onShowRaw: (show: boolean) => void }> = ({ output, showRaw, onShowRaw }) => {
  const all = copyAllText(output);
  if (!all) return null;
  return (
    <>
      <CopyButton text={all} label="Copy all" />
      <button type="button" className={styles.toggleButton} onClick={() => onShowRaw(!showRaw)}>
        {showRaw ? 'Hide raw' : 'Show raw'}
      </button>
    </>
  );
};

/** What a run produced: its message, then a section per declared output, or the final state params. */
export const WorkflowOutputBody: React.FC<WorkflowOutput & { showRaw?: boolean }> = ({ output, successMessage, raw, showRaw = false }) => {
  const entries = Object.entries(output ?? {});
  return (
    <>
      {successMessage && (
        <div className={styles.successMessage}>{successMessage}</div>
      )}
      {entries.length > 0 ? (
        <>
          {entries.map(([key, value]) => {
            const text = stringify(value);
            return (
              <section key={key} className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span className={styles.sectionName}>{key}</span>
                  <span className={styles.sectionMeta}>
                    {text.length.toLocaleString()} chars
                  </span>
                  <CopyButton text={text} />
                </div>
                <pre className={styles.sectionBody}>{text || '(empty)'}</pre>
              </section>
            );
          })}
          {showRaw && (
            <section className={styles.section}>
              <div className={styles.sectionHeader}>
                <span className={styles.sectionName}>__raw stateParams</span>
                <CopyButton text={raw} />
              </div>
              <pre className={styles.sectionBody}>{raw}</pre>
            </section>
          )}
        </>
      ) : (
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <span className={styles.sectionName}>raw stateParams</span>
            <span className={styles.sectionMeta}>
              {raw.length.toLocaleString()} chars
            </span>
            <CopyButton text={raw} />
          </div>
          <p className={styles.fallbackNote}>
            The workflow didn't declare an <code>outputParameters</code> contract,
            so the full final state-params snapshot is shown verbatim below.
          </p>
          <pre className={styles.sectionBody}>{raw}</pre>
        </section>
      )}
    </>
  );
};

const WorkflowOutputModal: React.FC<WorkflowOutputModalProps> = ({ onClose, ...result }) => {
  const [showRaw, setShowRaw] = useState(false);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-label="Workflow output"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <span className={styles.title}>Workflow output</span>
          <div className={styles.headerActions}>
            <WorkflowOutputActions output={result} showRaw={showRaw} onShowRaw={setShowRaw} />
            <button
              type="button"
              className={styles.closeButton}
              onClick={onClose}
              aria-label="Close"
            >
              ×
            </button>
          </div>
        </div>
        <div className={styles.body}>
          <WorkflowOutputBody {...result} showRaw={showRaw} />
        </div>
      </div>
    </div>
  );
};

export default WorkflowOutputModal;
