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

function stringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const CopyButton: React.FC<{ text: string; label?: string }> = ({ text, label }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={styles.copyButton}
      onClick={() => {
        navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => {
            /* clipboard blocked — ignore */
          });
      }}
    >
      {copied ? 'Copied' : (label ?? 'Copy')}
    </button>
  );
};

const WorkflowOutputModal: React.FC<WorkflowOutputModalProps> = ({
  output,
  successMessage,
  raw,
  onClose,
}) => {
  const [showRaw, setShowRaw] = useState(false);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const entries = output ? Object.entries(output) : [];
  const hasStructured = entries.length > 0;

  // Concatenated "copy all": the success message plus every output as
  // labelled sections. Skipped for the raw fallback (raw is itself
  // copyable in one click).
  const copyAllText = (() => {
    const parts: string[] = [];
    if (successMessage) parts.push(successMessage);
    for (const [k, v] of entries) {
      parts.push(`# ${k}\n\n${stringify(v)}`);
    }
    return parts.join('\n\n');
  })();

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
            {hasStructured && (
              <CopyButton text={copyAllText} label="Copy all" />
            )}
            {hasStructured && (
              <button
                type="button"
                className={styles.toggleButton}
                onClick={() => setShowRaw((v) => !v)}
              >
                {showRaw ? 'Hide raw' : 'Show raw'}
              </button>
            )}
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
          {successMessage && (
            <div className={styles.successMessage}>{successMessage}</div>
          )}
          {hasStructured ? (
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
        </div>
      </div>
    </div>
  );
};

export default WorkflowOutputModal;
