/**
 * PayloadModal — lightweight overlay for inspecting a single
 * tool-call payload (args or result). Triggered from the new tabular
 * ExecutionLog when the user clicks the args / result icon on a row.
 *
 * Implementation notes:
 *  - Plain fixed-position div, not <dialog>. <dialog> in jsdom (our
 *    unit-test env) needs polyfills, and we already control focus and
 *    backdrop styling explicitly so the platform <dialog> buys us
 *    little.
 *  - Closes on backdrop click + Escape. Both are wired into the same
 *    onClose callback so the parent state machine sees one event.
 *  - Renders the payload as pretty-printed JSON when it's a non-string
 *    object/array; otherwise as plain text. Long payloads scroll
 *    inside the modal body so the modal itself stays viewport-sized.
 */

import React, { useEffect } from 'react';

import styles from './PayloadModal.module.css';

interface PayloadModalProps {
  title: string;
  payload: unknown;
  onClose: () => void;
}

function formatPayload(payload: unknown): string {
  if (payload === undefined || payload === null) return '(empty)';
  if (typeof payload === 'string') {
    // Common shape: the server wraps results as JSON strings. Try to
    // peel that so the user sees structured output rather than escaped
    // braces. Non-JSON strings (shell stdout, etc.) fall through.
    const trimmed = payload.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return payload;
      }
    }
    return payload;
  }
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

const PayloadModal: React.FC<PayloadModalProps> = ({ title, payload, onClose }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const body = formatPayload(payload);

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <span className={styles.title}>{title}</span>
          <button
            type="button"
            className={styles.closeButton}
            onClick={onClose}
            aria-label="Close"
          >
            ×
          </button>
        </div>
        <pre className={styles.body}>{body}</pre>
      </div>
    </div>
  );
};

export default PayloadModal;
