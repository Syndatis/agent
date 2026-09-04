/**
 * ExecutionLog - Scrollable log of session execution events.
 *
 * Ported from electron-app. Event types are driven by the unified
 * Session SSE taxonomy (state_changed, tool_call, tool_result,
 * message_assistant, error, progress) via a small adapter in
 * AgentSessionView.
 */

import React, { useEffect, useRef, useState } from 'react';

import styles from './ExecutionLog.module.css';
import PayloadModal from './PayloadModal';
import Select from './Select';

export type ExecutionMessageType =
  | 'state-change'
  | 'llm-response'
  | 'tool-call'
  | 'tool-result'
  | 'error'
  | 'info'
  | 'human-input'
  /**
   * Context-compaction lifecycle event (preemptive condense, post-
   * overflow recovery, fat-tool-response shrink). Routed here from
   * AgentProgress payloads carrying `event: 'context_*'` — without
   * this dedicated type they used to fall through the state-change
   * case and render as "Entered state: unknown".
   */
  | 'compaction';

/**
 * One execution-log row. The legacy "event" shape (state changes,
 * errors, info, human-input prompts, etc.) keeps `content` / `preview`
 * / `details`. Tool events use the paired-row shape — the message id
 * IS the `tool_call_id`, the request side is captured at
 * tool_call_requested time, and the response side gets filled in when
 * the matching tool_call_finished fires. A single row therefore covers
 * both halves of the round-trip; the table view in ExecutionLog renders
 * a spinner in the response column until the result arrives.
 */
export interface ExecutionMessage {
  id: string;
  timestamp: Date;
  type: ExecutionMessageType;
  /** Headline shown on the row — usually the tool name or state name. */
  content: string;
  /**
   * Short, one-line snippet shown next to `content`. Typically a
   * compacted preview of the tool's most informative argument
   * (`command` for shell, `path` for fs ops, `key`/`value` for
   * memory ops). Kept short — the full JSON goes into `details`.
   */
  preview?: string;
  /**
   * Full JSON-serialisable payload (request arguments or response
   * body). Used as a fallback popup payload for non-tool rows and as
   * the args-side payload on legacy single-event tool rows.
   */
  details?: unknown;

  // ---- paired tool-call fields (only set when this row represents
  // a tool round-trip; type === 'tool-call' in that case). ----

  /** Marks this row as the paired call+result shape (vs legacy event). */
  toolPair?: boolean;
  /** Raw tool name (e.g. `shell_exec`, `fs_read`). */
  toolName?: string;
  /**
   * `wfDescription` from descriptive mode, when the LLM was forced to
   * supply one. Renders as the row's primary label; the tool name
   * appears as a subdued chip next to it.
   */
  description?: string;
  /** Full args payload — opens in PayloadModal when the args icon is clicked. */
  args?: unknown;
  /** Full result payload — opens in PayloadModal when the result icon is clicked. */
  result?: unknown;
  /** Lifecycle of the response side. */
  resultStatus?: 'pending' | 'done' | 'error';
  /**
   * Owning sub-agent for this row, when it came from something other than
   * the root workflow — e.g. a parallel explorer ("primary"/"secondary"/
   * "tertiary") or a delegated child workflow. Rendered as a small chip so
   * interleaved parallel steps are attributable. Undefined for the main line.
   */
  agent?: string;
}

interface ExecutionLogProps {
  messages: ExecutionMessage[];
}

const ICONS: Record<ExecutionMessageType, string> = {
  'state-change': '\u2192',
  'llm-response': '\u2709',
  'tool-call': '\u2699',
  'tool-result': '\u2714',
  error: '\u2716',
  info: '\u2139',
  'human-input': '\u270B',
  // Compression / collapse glyph for compaction events.
  compaction: '\u29C2',
};

const COLORS: Record<ExecutionMessageType, string> = {
  'state-change': '#9f7aea',
  'llm-response': '#38b2ac',
  'tool-call': '#f6ad55',
  'tool-result': '#48bb78',
  error: '#fc8181',
  info: '#a0aec0',
  'human-input': '#48bb78',
  compaction: '#ed8936',
};

interface PopupState {
  title: string;
  payload: unknown;
}

const ExecutionLog: React.FC<ExecutionLogProps> = ({ messages }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [filter, setFilter] = useState<ExecutionMessageType | 'all'>('all');
  const [popup, setPopup] = useState<PopupState | null>(null);

  useEffect(() => {
    if (autoScroll && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [messages, autoScroll]);

  const onScroll = () => {
    if (!containerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = containerRef.current;
    setAutoScroll(scrollHeight - scrollTop - clientHeight < 50);
  };

  const formatted = filter === 'all' ? messages : messages.filter((m) => m.type === filter);

  const formatTs = (ts: Date) =>
    ts.toLocaleTimeString('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

  const renderToolRow = (m: ExecutionMessage) => {
    const hasArgs = m.args !== undefined && m.args !== null;
    const hasResult = m.result !== undefined && m.result !== null;
    const status = m.resultStatus ?? 'pending';
    const labelStyle = { color: COLORS['tool-call'] } as const;
    return (
      <tr key={m.id} className={styles.toolRow}>
        <td className={styles.timestampCell}>{formatTs(m.timestamp)}</td>
        <td className={styles.labelCell}>
          {m.agent && (
            <span className={styles.agentChip} title={`Run by ${m.agent}`}>
              {m.agent}
            </span>
          )}
          {m.description ? (
            <>
              <span className={styles.description}>{m.description}</span>
              <span className={styles.toolNameChip} style={labelStyle}>
                [{m.toolName}]
              </span>
            </>
          ) : (
            <>
              <span className={styles.toolNameMain} style={labelStyle}>
                {m.toolName}
              </span>
              {m.preview && (
                <span className={styles.argsPreview} title={m.preview}>
                  {m.preview}
                </span>
              )}
            </>
          )}
        </td>
        <td className={styles.iconCell}>
          {hasArgs ? (
            <button
              type="button"
              className={styles.payloadIcon}
              onClick={() =>
                setPopup({ title: `Args — ${m.toolName ?? 'tool'}`, payload: m.args })
              }
              title="Show request arguments"
              aria-label="Show request arguments"
            >
              ●
            </button>
          ) : (
            <span className={styles.iconEmpty}>—</span>
          )}
        </td>
        <td className={styles.iconCell}>
          {status === 'pending' ? (
            <span className={styles.spinner} title="Tool is running" aria-label="Running">
              ◌
            </span>
          ) : hasResult ? (
            <button
              type="button"
              className={`${styles.payloadIcon} ${
                status === 'error' ? styles.payloadIconError : ''
              }`}
              onClick={() =>
                setPopup({
                  title:
                    status === 'error'
                      ? `Error — ${m.toolName ?? 'tool'}`
                      : `Result — ${m.toolName ?? 'tool'}`,
                  payload: m.result,
                })
              }
              title={status === 'error' ? 'Show error payload' : 'Show response payload'}
              aria-label={status === 'error' ? 'Show error payload' : 'Show response payload'}
            >
              {status === 'error' ? '✖' : '●'}
            </button>
          ) : (
            <span className={styles.iconEmpty}>—</span>
          )}
        </td>
      </tr>
    );
  };

  const renderEventRow = (m: ExecutionMessage) => (
    <tr key={m.id} className={styles.eventRow}>
      <td className={styles.timestampCell}>{formatTs(m.timestamp)}</td>
      <td className={styles.eventCell} colSpan={3}>
        <span className={styles.icon} style={{ color: COLORS[m.type] }}>
          {ICONS[m.type]}
        </span>
        <span className={styles.content}>{m.content}</span>
        {m.preview && (
          <span className={styles.argsPreview} title={m.preview}>
            {m.preview}
          </span>
        )}
        {m.details !== undefined && m.details !== null && (
          <button
            type="button"
            className={styles.payloadIcon}
            onClick={() => setPopup({ title: m.content || 'Payload', payload: m.details })}
            title="Show payload"
            aria-label="Show payload"
          >
            ●
          </button>
        )}
      </td>
    </tr>
  );

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <span className={styles.title}>Execution Log</span>
        <div className={styles.filter}>
          <Select
            value={filter}
            onChange={(v) => setFilter(v as any)}
            options={[
              { value: 'all', label: 'All' },
              { value: 'state-change', label: 'States' },
              { value: 'tool-call', label: 'Tool Calls' },
              { value: 'tool-result', label: 'Tool Results' },
              { value: 'compaction', label: 'Compaction' },
              { value: 'error', label: 'Errors' },
              { value: 'info', label: 'Info' },
            ]}
          />
        </div>
      </div>
      <div ref={containerRef} className={styles.messages} onScroll={onScroll}>
        {formatted.length === 0 ? (
          <div className={styles.empty}>No events yet</div>
        ) : (
          <table className={styles.table}>
            <colgroup>
              <col style={{ width: 64 }} />
              <col />
              <col style={{ width: 36 }} />
              <col style={{ width: 36 }} />
            </colgroup>
            <tbody>
              {formatted.map((m) =>
                m.toolPair ? renderToolRow(m) : renderEventRow(m),
              )}
            </tbody>
          </table>
        )}
      </div>
      {popup && (
        <PayloadModal
          title={popup.title}
          payload={popup.payload}
          onClose={() => setPopup(null)}
        />
      )}
    </div>
  );
};

export default ExecutionLog;
