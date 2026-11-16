/**
 * AgentSessionView - the unified chat + workflow renderer.
 *
 * Wraps a single agent session identified by `sessionId`, subscribing to
 * its SSE event stream and exposing input surfaces appropriate to the
 * session type:
 *   - chat: free-form textarea that posts messages
 *   - workflow: right-side WorkflowGraphView + ExecutionLog, plus a
 *     human-input option form that surfaces when the session emits
 *     `human_input_required`.
 *
 * Event handling: the shared transcript reducer owns all transcript state;
 * the desktop-local reducer owns workflow inspector and execution-log state.
 * The server's SSE route replays history before attaching the live
 * client, so late-connecting clients catch up automatically; the seed
 * dedupe logic keeps that from double-rendering snapshot messages.
 */

import {
  applyEvent as applySharedEvent,
  describeToolCall,
  initialState as initialSharedState,
  projectRun,
  pushOptimisticUser,
  removeOptimisticUser,
  seedFromSnapshot as seedSharedFromSnapshot,
  visibleEntries as sharedVisibleEntries,
  type Entry as SharedEntry,
  type HumanInputOption,
  type HumanInputRequest,
  type SessionStatus,
  type SessionEventLike,
  type ToolCallEntry as SharedToolCallEntry,
  type SessionSnapshotLike,
  type ChatGoal,
  type ExecutorModelCatalog,
  type SessionAttachment,
  type ViewState as SharedViewState,
  sessionKindLabel,
} from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';


import { useShowReasoning } from '../hooks/useShowReasoning';
import { useTodoList } from '../hooks/useTodoList';
import { useTodoPanel } from '../hooks/useTodoPanel';
import { runsOnLabel } from '../lib/agent-labels';
import {
  SessionEvent,
  SessionSnapshot,
  compactSession,
  deleteAgentSession,
  getAgentSession,
  getExecutorModels,
  getRunEvents,
  getSessionEvent,
  interruptSession,
  listDeliverables,
  resumeSession,
  provideSessionInput,
  sendSessionMessage,
  setSessionWorkingDirectory,
  subscribeSession,
} from '../lib/api';
import { errorText } from '../lib/error-text';
import { todoCallFinished } from '../lib/todo-events';
import { todoCallList, todoTitlesByList } from '../lib/todo-tree';


import styles from './AgentSessionView.module.css';
import AgentSettingsSwitcher, { type AgentSettings } from './AgentSettingsSwitcher';
import ConnectionSwitcher, { type SwitchedConnection } from './ConnectionSwitcher';
import DirectoryPicker from './DirectoryPicker';
import ExecutionLog from './ExecutionLog';
import GoalControl from './GoalControl';
import Message, { MessageTextBlock, ThinkingBlock } from './Message';
import { OUTLINE_ROOT_KEY, ancestorKeys } from './outline';
import OutlineTree from './OutlineTree';
import ProjectDashboardLink from './ProjectDashboardLink';
import ProjectFolderView, { readDeliverablesOnly, writeDeliverablesOnly } from './ProjectFolderView';
import RecentArtifacts from './RecentArtifacts';
import {
  SessionViewState,
  applySessionEvent,
  initialSessionViewState,
  seedSessionViewState,
} from './sessionEventReducer';
import SessionLaunchNotice from './SessionLaunchNotice';
import TodoPanel from './TodoPanel';
import { TodoTitlesContext } from './todoTitles';
import TranscriptTree, { buildTree } from './TranscriptTree';
import WorkflowGraphView from './WorkflowGraphView';
import WorkflowOutputModal from './WorkflowOutputModal';

export interface AgentSessionViewProps {
  sessionId: string;
  session?: SessionSnapshot;
  onClosed?: (sessionId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenProject?: (projectId: string) => void;
}

// ---- reducer action types ----------------------------------------

type ViewAction =
  | { type: 'event'; event: SessionEvent }
  | {
      type: 'seed';
      currentState?: string;
      awaitingInput?: boolean;
      /**
       * Captured workflow result from the snapshot. Passed through to
       * `seedSessionViewState` so already-completed workflow sessions load
       * with their output ready to view (no need to wait on an SSE
       * event that won't fire).
       */
      result?: unknown;
      /**
       * Session status from the snapshot. A session opened mid-turn
       * (`running`) must seed the composer LOCKED — otherwise the user
       * can type into what looks like an idle chat and the send is
       * silently rejected server-side ("already processing").
       */
      status?: SessionStatus;
    }
  | { type: 'setError'; error: string | null }
  | { type: 'setSending'; sending: boolean }
  | { type: 'clearHumanInput' };

function reducer(state: SessionViewState, action: ViewAction): SessionViewState {
  switch (action.type) {
    case 'event':
      return applySessionEvent(state, action.event);
    case 'seed':
      return seedSessionViewState(state, {
        currentState: action.currentState,
        awaitingInput: action.awaitingInput,
        result: action.result,
        status: action.status,
      });
    case 'setError':
      return { ...state, error: action.error };
    case 'setSending':
      return { ...state, sending: action.sending };
    case 'clearHumanInput':
      return { ...state, awaitingInput: false, humanInput: null };
    default:
      return state;
  }
}

/**
 * The SHARED transcript model, reduced alongside the desktop-local one.
 *
 * `@syndatis-agent/session-view` owns the transcript: entries, their ordering,
 * and the group paths that nest a sub-workflow's or subagent's work. The
 * desktop reducer beside it keeps what the shared model deliberately does not
 * cover — the execution log, workflow memory, state params, the graph — so the
 * inspector panes are untouched by this. Only the transcript is rendered from
 * here, which is what makes a fix like per-run subagent boxes land on every
 * surface at once instead of being reimplemented per client.
 */
type SharedAction =
  | { type: 'event'; event: SessionEvent }
  | { type: 'seed'; snapshot: SessionSnapshot }
  | {
      type: 'echo';
      content: string;
      /**
       * Attachments the user sent with the message, split by kind. Passed
       * straight through to `pushOptimisticUser` so the optimistic echo
       * carries the same images/audio the server's `message_user` event
       * will — the shared model settles the echo by matching content AND
       * attachment counts, so a mismatch would double the bubble.
       */
      attachments?: { images?: SessionAttachment[]; audio?: SessionAttachment[] };
    }
  | { type: 'rollback-echo'; id: string };

interface SharedActionResult {
  state: SharedViewState;
  optimisticId?: string;
}

/** Apply one action outside React's reducer contract; the projection mutates by design. */
function applySharedAction(state: SharedViewState, action: SharedAction): SharedActionResult {
  switch (action.type) {
    case 'event':
      return { state: applySharedEvent(state, action.event as SessionEventLike) };
    case 'seed': {
      // Seeding REPLACES the state, and the SSE effect subscribes independently
      // of the effect that awaits the snapshot fetch — so on the path
      // production actually uses (App.tsx mounts without a snapshot) the
      // server's from-#0 replay can land FIRST and be thrown away, leaving a
      // permanently blank transcript. Anything already reduced therefore wins:
      // it came from the same log the seed would have rebuilt from.
      const seeded = seedSharedFromSnapshot(action.snapshot as SessionSnapshotLike);
      return { state: state.entries.length > 0 ? state : seeded };
    }
    case 'echo': {
      // The user's own message, shown immediately rather than after the server
      // round-trip. Deduped against the matching `message_user` event by the
      // shared model itself.
      return {
        state,
        optimisticId: pushOptimisticUser(state, action.content, action.attachments),
      };
    }
    case 'rollback-echo':
      removeOptimisticUser(state, action.id);
      return { state };
    default:
      return { state };
  }
}

/**
 * The shared projection is intentionally an efficient mutable model. Keep it
 * in a ref and use a tiny, pure version reducer only to notify React. Calling
 * the mutating projection from a React reducer caused StrictMode to apply one
 * action twice to the same prior state (two optimistic messages per click).
 */
function useSharedTranscript(): [
  SharedViewState,
  (action: SharedAction) => string | undefined,
] {
  const stateRef = useRef<SharedViewState | null>(null);
  if (stateRef.current === null) stateRef.current = initialSharedState();
  const [, renderVersion] = useReducer((version: number) => version + 1, 0);
  const dispatchAction = useCallback((action: SharedAction): string | undefined => {
    const result = applySharedAction(stateRef.current!, action);
    stateRef.current = result.state;
    renderVersion();
    return result.optimisticId;
  }, []);
  return [stateRef.current, dispatchAction];
}

// ---- helpers -------------------------------------------------------

/**
 * Layout-persistence storage for react-resizable-panels. Node 22 exposes
 * a localStorage GLOBAL whose methods are undefined unless the process
 * was started with --localstorage-file, so the classic `typeof` guard
 * passes and the library then crashes on `storage.getItem`. Probe the
 * method itself and fall back to a no-op store (tests, SSR).
 */
const layoutStorage =
  typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
    ? localStorage
    : { getItem: () => null, setItem: () => {} };


function formatToolArgs(args: unknown): string {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

// ---- child: tool call panel ---------------------------------------

/**
 * The chat composer, deliberately SELF-CONTAINED: the draft text lives in
 * local state here, not in AgentSessionView. When it lived in the parent,
 * every keystroke re-rendered the entire session view — including every
 * Markdown+Prism render in the transcript — which made typing lag scale
 * with conversation size (extremely, on long agentic sessions).
 */
/**
 * Client-side cap on attachments per message. The server enforces the same
 * count (10) plus per-file and total byte caps; catching it here shows the
 * limit in the composer instead of surfacing a 400 after the fact.
 */
const MAX_ATTACHMENTS = 10;

const ChatComposer: React.FC<{
  sending: boolean;
  onSend: (text: string, attachments?: SessionAttachment[]) => void | Promise<void>;
  onInterrupt: () => void;
  /**
   * Pre-fill for the draft: a trailing user message the server stripped
   * on resume (its turn never ran). Applied once, and only while the
   * draft is still empty — never clobbers what the user is typing.
   */
  initialText?: string;
}> = React.memo(({ sending, onSend, onInterrupt, initialText }) => {
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<SessionAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  useEffect(() => {
    if (initialText) setText((cur) => (cur ? cur : initialText));
  }, [initialText]);

  /**
   * Read picked / dropped / pasted files into base64 attachments. Only
   * image/* and audio/* are taken (the server's allowed mimeTypes), the
   * `data:<mime>;base64,` prefix is stripped (the wire contract wants raw
   * base64), and the list is capped at MAX_ATTACHMENTS with a visible
   * error rather than a silent drop.
   */
  const addFiles = useCallback(
    (files: File[]) => {
      const accepted = files.filter(
        (f) => f.type.startsWith('image/') || f.type.startsWith('audio/'),
      );
      if (accepted.length === 0) return;
      const room = MAX_ATTACHMENTS - attachments.length;
      if (room <= 0) {
        setAttachError(`Up to ${MAX_ATTACHMENTS} files per message.`);
        return;
      }
      const taken = accepted.slice(0, room);
      setAttachError(
        taken.length < accepted.length ? `Up to ${MAX_ATTACHMENTS} files per message.` : null,
      );
      for (const file of taken) {
        const reader = new FileReader();
        reader.onload = () => {
          const url = typeof reader.result === 'string' ? reader.result : '';
          const base64 = url.slice(url.indexOf(',') + 1);
          setAttachments((prev) => [
            ...prev,
            { data: base64, mimeType: file.type, name: file.name },
          ]);
        };
        reader.onerror = () => setAttachError(`Could not read ${file.name}.`);
        reader.readAsDataURL(file);
      }
    },
    [attachments],
  );

  const removeAttachment = useCallback((index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
    setAttachError(null);
  }, []);

  const send = async () => {
    const t = text.trim();
    if ((!t && attachments.length === 0) || sending) return;
    setText('');
    try {
      await onSend(t, attachments.length > 0 ? attachments : undefined);
      // Cleared only once the send succeeded — a failure keeps them so the
      // message can be retried without re-picking the files.
      setAttachments([]);
      setAttachError(null);
    } catch {
      // handleSend already reported the error and rolled the echo back.
    }
  };

  return (
    <div
      className={styles.inputArea}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={(e) => {
        e.preventDefault();
        addFiles(Array.from(e.dataTransfer?.files ?? []));
      }}
    >
      {attachError && <div className={styles.attachError}>{attachError}</div>}
      {attachments.length > 0 && (
        <div className={styles.attachmentChips}>
          {attachments.map((a, i) => (
            <div key={`${a.name ?? a.mimeType}-${i}`} className={styles.chip}>
              {a.mimeType.startsWith('image/') ? (
                <img
                  className={styles.chipThumb}
                  src={`data:${a.mimeType};base64,${a.data}`}
                  alt={a.name ?? 'Attached image'}
                />
              ) : (
                <span className={styles.chipThumb} aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                    <path
                      d="M9 18V5l12-2v13"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <circle cx="6" cy="18" r="3" stroke="currentColor" strokeWidth="2" />
                    <circle cx="18" cy="16" r="3" stroke="currentColor" strokeWidth="2" />
                  </svg>
                </span>
              )}
              <span className={styles.chipName}>{a.name ?? a.mimeType}</span>
              <button
                type="button"
                className={styles.chipRemove}
                onClick={() => removeAttachment(i)}
                title={`Remove ${a.name ?? 'attachment'}`}
                aria-label={`Remove ${a.name ?? 'attachment'}`}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <textarea
        className={styles.textarea}
        placeholder="Type a message… (Ctrl/Cmd+Enter to send)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files).filter(
            (f) => f.type.startsWith('image/') || f.type.startsWith('audio/'),
          );
          if (files.length > 0) {
            e.preventDefault();
            addFiles(files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void send();
          }
        }}
        disabled={sending}
        data-testid="chat-input"
      />
      <div className={styles.inputRow}>
        <span className={styles.hint}>Ctrl/Cmd+Enter to send</span>
        <div className={styles.composerButtons}>
          <label className={styles.attachButton} title="Attach images or audio">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>Attach</span>
            {/* The real picker: visually hidden, driven by the label. */}
            <input
              type="file"
              accept="image/*,audio/*"
              multiple
              className={styles.hiddenFileInput}
              onChange={(e) => {
                addFiles(Array.from(e.target.files ?? []));
                // Reset so picking the same file twice still fires a change.
                e.target.value = '';
              }}
            />
          </label>
          {sending ? (
            <button
              className={`${styles.sendButton} ${styles.stopButton}`}
              onClick={onInterrupt}
              title="Stop the model"
              data-testid="stop-button"
            >
              <span className={styles.spinner} aria-hidden="true" />
              Working — Stop
            </button>
          ) : (
            <button
              className={styles.sendButton}
              onClick={() => void send()}
              disabled={text.trim() === '' && attachments.length === 0}
              data-testid="send-button"
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
ChatComposer.displayName = 'ChatComposer';

/**
 * One entry of the SHARED transcript model.
 *
 * Deliberately NOT memoized: the shared reducer mutates entries in place
 * (`bubble.content += delta`, `call.status = 'done'`), so a `React.memo`
 * comparison on `entry` can never invalidate and a streaming bubble would
 * freeze on its first delta. The `TRANSCRIPT_TAIL` cap bounds what this costs.
 *
 * The desktop twin of `TranscriptRow`, against `session-view`'s `Entry` instead
 * of the local `TranscriptMessage`. Presentation is deliberately unchanged —
 * same bubbles, same tool panels, same markers — so this swap is a change of
 * MODEL, not of look. Nesting is the one real difference: a sub-workflow's or
 * subagent's work arrives carrying a group path and is folded into a box by
 * `TranscriptTree`, rather than being threaded into its tool call by hand.
 */
/** The session a row belongs to, for what a row loads on demand (a closed run, a cut result). */
const SessionIdContext = React.createContext<string | undefined>(undefined);

/**
 * A subagent run the outline replay left closed: its steps are loaded, and
 * projected on their own, when it is opened. A whole log on open took minutes
 * on a phone; nearly all of it was the steps of runs nobody looked at.
 */
const CollapsedRun: React.FC<{
  entry: Extract<SharedEntry, { kind: 'collapsed' }>;
  showReasoning: boolean;
  onOpenSession?: (sessionId: string) => void;
}> = ({ entry, showReasoning, onOpenSession }) => {
  const sessionId = React.useContext(SessionIdContext);
  const [run, setRun] = useState<{ state: SharedViewState; omitted: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (run || !sessionId) return;
    setLoading(true);
    setError('');
    try {
      const { events, omitted } = await getRunEvents(sessionId, entry.runId, entry.fromSeq, entry.toSeq);
      setRun({ state: projectRun(events as Array<{ seq: number; event: SessionEventLike }>), omitted });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div data-testid="msg-collapsed-run" className={styles.collapsedRun}>
      <button type="button" className={styles.collapsedRunToggle} onClick={() => void toggle()} aria-expanded={open}>
        {open ? '▾ Hide this run’s steps' : '▸ Show this run’s steps'}
      </button>
      {open && loading && <div className={styles.narration}>Loading…</div>}
      {open && error && <div className={styles.subError}>{error}</div>}
      {open && run && (
        <>
          {run.omitted > 0 && <div className={styles.narration}>{run.omitted.toLocaleString()} earlier steps not shown</div>}
          <TranscriptTree
            state={run.state}
            entries={sharedVisibleEntries(run.state)}
            collapsedGroups={collapsed}
            onToggle={(key) => setCollapsed((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })}
            renderEntry={(inner) => (
              <SharedEntryRow key={inner.id} entry={inner} showReasoning={showReasoning} onOpenSession={onOpenSession} />
            )}
          />
        </>
      )}
    </div>
  );
};

const SharedEntryRow: React.FC<{
  entry: SharedEntry;
  showReasoning: boolean;
  onOpenSession?: (sessionId: string) => void;
}> = ({ entry, showReasoning, onOpenSession }) => {
  if (entry.kind === 'collapsed') {
    return <CollapsedRun entry={entry} showReasoning={showReasoning} onOpenSession={onOpenSession} />;
  }
  if (entry.kind === 'narration') {
    return (
      <div data-testid="msg-narration" className={styles.narration}>
        <span className={styles.narrationLabel}>⟳ Live update</span>
        <span className={styles.narrationText}>{entry.content}</span>
      </div>
    );
  }

  if (entry.kind === 'compaction') {
    const size = (n: number | null) => (n === null ? '?' : n.toLocaleString());
    return (
      <div data-testid="msg-compaction" className={styles.compaction}>
        <span className={styles.compactionIcon} aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
            <path
              d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <span>
          Context compacted: ~{size(entry.before)} → ~{size(entry.after)} tokens
          {entry.strategy ? ` (${entry.strategy})` : ''}
        </span>
      </div>
    );
  }

  if (entry.kind === 'notice') {
    // The shared model reports run-level outcomes (a subagent finishing, a run
    // stopping) as notices; the local reducer had no equivalent and dropped
    // them on the floor.
    return (
      <div
        data-testid={`msg-notice-${entry.level}`}
        className={entry.level === 'error' ? styles.subError : styles.narration}
      >
        <span className={styles.narrationText}>{entry.content}</span>
      </div>
    );
  }

  if (entry.kind === 'transition') {
    return (
      <div data-testid="msg-transition" className={styles.transition}>
        <div className={styles.transitionHeader}>
          <span className={styles.transitionArrow}>→</span>
          <span className={styles.transitionState}>{entry.to}</span>
          {entry.from && <span className={styles.transitionName}>from {entry.from}</span>}
        </div>
        {entry.transition && (
          <details className={styles.transitionDetails}>
            <summary>{entry.emitter ? `${entry.emitter} · ` : ''}view argument</summary>
            <pre>{entry.transition}</pre>
          </details>
        )}
      </div>
    );
  }

  if (entry.kind === 'user') {
    // Attached images/audio render as REAL elements above the bubble text —
    // never as Markdown: Message.tsx deliberately suppresses model-authored
    // `img` tags, and the user's own attachments are not model output.
    const images = entry.images ?? [];
    const audio = entry.audio ?? [];
    return (
      <div data-testid="msg-user">
        {images.length > 0 && (
          <div className={styles.attachmentThumbs}>
            {images.map((img, i) => (
              <img
                key={`${img.name ?? 'image'}-${i}`}
                className={styles.attachmentThumb}
                src={`data:${img.mimeType};base64,${img.data}`}
                alt={img.name ?? 'Attached image'}
              />
            ))}
          </div>
        )}
        {audio.length > 0 && (
          <div className={styles.attachmentThumbs}>
            {audio.map((clip, i) => (
              <span key={`${clip.name ?? 'audio'}-${i}`} className={styles.attachmentFileChip}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path
                    d="M9 18V5l12-2v13"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle cx="6" cy="18" r="3" stroke="currentColor" strokeWidth="2" />
                  <circle cx="18" cy="16" r="3" stroke="currentColor" strokeWidth="2" />
                </svg>
                {clip.name ?? 'Audio clip'}
              </span>
            ))}
          </div>
        )}
        <Message
          text={
            { content: entry.content } as unknown as import('@syndatis-agent/core/classes/LLMExecutor').Response
          }
          type="user"
        />
      </div>
    );
  }

  // ---- assistant ----
  const hasSegments = entry.segments.length > 0;
  const hasBody = !!entry.content || !!entry.thinking || entry.streaming || hasSegments;
  const hasToolCalls = entry.tools.length > 0;
  if (!hasBody && !hasToolCalls) return null;

  // Sub-workflow detail nests as its own box via the group path, so the tool
  // panel does not also thread a sub-window of its own.
  // The shared model puts a failure in `error` and leaves `result` unset, where
  // the local reducer folded both into `result`; ToolCallPanel renders only
  // `result`, so without this every failed tool call loses its message.
  const renderToolPanel = (tc: SharedToolCallEntry) => (
    <ToolCallPanel
      key={tc.id}
      call={tc.error != null && tc.result === undefined ? { ...tc, result: tc.error } : tc}
      onOpenSession={onOpenSession}
    />
  );

  let toolCallNodes: React.ReactNode = null;
  let topReasoning: string | undefined = entry.thinking || undefined;
  const segmentsHaveText = hasSegments && entry.segments.some((s) => s.kind === 'text');
  if (hasSegments) {
    topReasoning = undefined; // reasoning renders inline, in order
    const byId = new Map(entry.tools.map((tc) => [tc.id, tc]));
    const referenced = new Set<string>();
    const lastIdx = entry.segments.length - 1;
    const segmentNodes = entry.segments.map((seg, i) => {
      if (seg.kind === 'thinking') {
        return (
          <ThinkingBlock
            key={`seg-${entry.id}-${i}`}
            text={seg.text}
            hideReasoning={!showReasoning}
            streaming={entry.streaming && i === lastIdx}
          />
        );
      }
      if (seg.kind === 'text') {
        return <MessageTextBlock key={`seg-${entry.id}-${i}`} text={seg.text} />;
      }
      return seg.ids.map((id) => {
        const tc = byId.get(id);
        if (!tc) return null;
        referenced.add(id);
        return renderToolPanel(tc);
      });
    });
    const leftovers = entry.tools.filter((tc) => !referenced.has(tc.id));
    toolCallNodes = (
      <>
        {segmentNodes}
        {leftovers.map(renderToolPanel)}
      </>
    );
  } else if (hasToolCalls) {
    toolCallNodes = entry.tools.map(renderToolPanel);
  }

  return (
    <div data-testid="msg-assistant">
      {entry.source && (
        <span className={styles.sourceChip} data-testid="msg-source">
          {entry.source}
        </span>
      )}
      {hasBody ? (
        <Message
          text={
            {
              content: segmentsHaveText ? '' : entry.content,
              reasoningText: topReasoning,
            } as unknown as import('@syndatis-agent/core/classes/LLMExecutor').Response
          }
          type="agent"
          hideReasoning={!showReasoning}
          streaming={entry.streaming && !hasSegments}
          middleSlot={toolCallNodes}
        />
      ) : (
        toolCallNodes
      )}
    </div>
  );
};

const ToolCallPanel: React.FC<{
  call: SharedToolCallEntry;
  onOpenSession?: (sessionId: string) => void;
}> = ({ call, onOpenSession }) => {
  // Workflow tool calls (run_*) drive a live sub-window, so default them to
  // expanded; ordinary tool calls stay collapsed. The header ▾/▸ toggles the
  // whole panel — including the sub-window.
  const [expanded, setExpanded] = useState(!!call.name?.startsWith('run_'));
  // A workflow or subagent invoked as a tool renders its own box in the
  // transcript, carrying the same report — so show this call's ARGUMENTS (what
  // the model asked for) but not its result, which would duplicate the box
  // immediately below. The dedicated sub-window this used to render was
  // replaced by that box when the transcript moved onto the shared model.
  const isDelegatingCall =
    !!call.name?.startsWith('run_') && call.status !== 'error';
  // The replay sent a preview of a long result or argument; the whole of it
  // is one request away.
  const sessionId = React.useContext(SessionIdContext);
  const [whole, setWhole] = useState<{ args?: unknown; result?: unknown } | null>(null);
  const [loadingWhole, setLoadingWhole] = useState(false);
  const loadWhole = async () => {
    if (!sessionId || !call.truncated) return;
    setLoadingWhole(true);
    try {
      const { event } = await getSessionEvent(sessionId, call.truncated.seq);
      const data = (event.data ?? {}) as { arguments?: unknown; result?: unknown };
      setWhole(event.type.endsWith('tool_call') ? { args: data.arguments } : { result: data.result });
    } catch {
      setWhole(null);
    } finally {
      setLoadingWhole(false);
    }
  };
  const args = whole?.args ?? call.args;
  const result = whole?.result ?? call.result;
  const statusText =
    call.status === 'pending' ? 'running…' : call.status === 'error' ? 'error' : 'done';
  // The model's own wfDescription, else a short account of what the call
  // touches; the raw name only when there is neither, and in the hover. A TODO
  // call is labelled from its result, with its elements named by title.
  const todoTitleOf = React.useContext(TodoTitlesContext);
  const todoList = todoCallList(call.args);
  const description = describeToolCall(call.name, call.args, { result: call.result ?? call.error, titleOf: (id) => todoTitleOf(id, todoList) });
  return (
    <>
      <SessionLaunchNotice call={call} onOpenSession={onOpenSession} />
      <div className={styles.toolPanel}>
        <div className={styles.toolPanelHeader} onClick={() => setExpanded((e) => !e)}>
          <span>{expanded ? '▾' : '▸'}</span>
          {description ? (
            <span className={styles.toolPanelDesc} title={call.name}>
              {description}
            </span>
          ) : (
            <span className={styles.toolPanelName}>{call.name}</span>
          )}
          <span className={styles.toolPanelStatus}>{statusText}</span>
        </div>
        {expanded && (
          <div className={styles.toolPanelBody}>
            <span className={styles.toolPanelLabel}>arguments</span>
            {formatToolArgs(args) || '(none)'}
            {result !== undefined && !isDelegatingCall && (
              <>
                <span className={styles.toolPanelLabel}>result</span>
                {formatToolArgs(result)}
              </>
            )}
            {call.truncated && !whole && sessionId && (
              <button type="button" className={styles.collapsedRunToggle} onClick={() => void loadWhole()} disabled={loadingWhole}>
                {loadingWhole ? 'Loading…' : `Show all ${call.truncated.length.toLocaleString()} characters`}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
};

const HumanInputForm: React.FC<{
  request: HumanInputRequest;
  onSubmit: (option: string, params?: Record<string, unknown>) => void;
}> = ({ request, onSubmit }) => {
  const [selectedOption, setSelectedOption] = useState<HumanInputOption | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});

  const handleChoose = (opt: HumanInputOption) => {
    if (opt.requiredParams && opt.requiredParams.length > 0) {
      setSelectedOption(opt);
      setParamValues({});
    } else {
      onSubmit(opt.name);
    }
  };

  const submitWithParams = () => {
    if (!selectedOption) return;
    const parsed: Record<string, unknown> = {};
    for (const p of selectedOption.requiredParams ?? []) {
      const raw = paramValues[p.name] ?? '';
      if (p.type === 'number') parsed[p.name] = Number(raw);
      else if (p.type === 'boolean') parsed[p.name] = raw === 'true';
      else parsed[p.name] = raw;
    }
    onSubmit(selectedOption.name, parsed);
    setSelectedOption(null);
    setParamValues({});
  };

  return (
    <div className={styles.humanInputForm}>
      <div className={styles.humanInputPrompt}>{request.prompt}</div>
      {!selectedOption ? (
        <div className={styles.humanInputOptions}>
          {request.options.map((opt) => (
            <button
              key={opt.name}
              className={styles.optionButton}
              onClick={() => handleChoose(opt)}
            >
              <strong>{opt.label}</strong>
              {opt.description && <span>{opt.description}</span>}
            </button>
          ))}
        </div>
      ) : (
        <div className={styles.paramInputForm}>
          <div>
            <strong>{selectedOption.label}</strong> — fill in parameters:
          </div>
          {(selectedOption.requiredParams ?? []).map((p) => (
            <div key={p.name} className={styles.paramInputField}>
              <label htmlFor={`param-${p.name}`}>{p.label ?? p.name}</label>
              <input
                id={`param-${p.name}`}
                type={p.type === 'number' ? 'number' : 'text'}
                value={paramValues[p.name] ?? ''}
                onChange={(e) =>
                  setParamValues((prev) => ({ ...prev, [p.name]: e.target.value }))
                }
              />
            </div>
          ))}
          <div className={styles.paramInputActions}>
            <button className={styles.paramInputSubmit} onClick={submitWithParams}>
              Submit
            </button>
            <button
              className={styles.paramInputCancel}
              onClick={() => setSelectedOption(null)}
            >
              Back
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

// ---- main component -----------------------------------------------

/** How long the stream may go quiet before an unmarked replay is taken as done. */
const REPLAY_QUIET_MS = 1500;

const AgentSessionView: React.FC<AgentSessionViewProps> = ({
  sessionId,
  session: initialSession,
  onClosed,
  onOpenSession,
  onOpenProject,
}) => {
  const [session, setSession] = useState<SessionSnapshot | null>(initialSession ?? null);
  // The goal of a top-level chat: from the snapshot, then kept current by `goal_updated` events.
  const [goal, setGoal] = useState<ChatGoal | null | undefined>(undefined);
  const effectiveGoal = goal !== undefined ? goal : ((session?.metadata as { goal?: ChatGoal } | undefined)?.goal ?? null);
  const [loading, setLoading] = useState(!initialSession);
  // The server replays the session's history into the SSE stream before live
  // events. Gate the transcript on it so a freshly-opened session shows a
  // loading screen (not a visible build-up) and then snaps to the newest
  // message, instead of rendering mid-replay and never reaching the bottom.
  const [replaying, setReplaying] = useState(true);
  const [state, dispatch] = useReducer(reducer, initialSessionViewState());
  // The transcript is rendered from this one; `state` still drives the
  // inspector panes. Both are fed the same events, from the same places.
  const [shared, dispatchShared] = useSharedTranscript();
  const [sidePanelOpen, setSidePanelOpen] = useState(true);
  const [folderViewOpen, setFolderViewOpen] = useState(false);
  const [folderDeliverables, setFolderDeliverables] = useState(readDeliverablesOnly);
  const [deliverableCount, setDeliverableCount] = useState<number | null>(null);
  const [folderTab, setFolderTab] = useState<'deliverables' | 'artifacts'>('deliverables');
  const [artifactCount, setArtifactCount] = useState<number | null>(null);
  const folderTabsId = useId();
  const folderTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  // Editable working directory (chat sessions): where the file/shell tools run.
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState('');
  const [savingDir, setSavingDir] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [switchingConnection, setSwitchingConnection] = useState(false);
  // Where it was moved to, until the reloaded session says so itself.
  const [movedTo, setMovedTo] = useState<SwitchedConnection | null>(null);
  // A chat that runs a CLI (Claude Code, Codex): its model and effort, changed from the bar.
  const [changingAgentSettings, setChangingAgentSettings] = useState(false);
  const [agentSettings, setAgentSettings] = useState<AgentSettings | null>(null);
  const [agentCatalog, setAgentCatalog] = useState<ExecutorModelCatalog | null>(null);
  const externalProvider = session?.metadata?.externalProvider;
  const agentProvider = typeof externalProvider === 'string' ? externalProvider : undefined;
  useEffect(() => {
    if (agentProvider !== 'claude-code' && agentProvider !== 'codex') return;
    let alive = true;
    // The CLI's own catalogue: it names the model in the bar and fills the pickers.
    Promise.resolve()
      .then(() => getExecutorModels(agentProvider))
      .then((catalog) => { if (alive) setAgentCatalog(catalog); })
      .catch(() => { if (alive) setAgentCatalog({ models: [], efforts: [], warning: 'Could not load the CLI\'s models; enter a model ID.' }); });
    return () => { alive = false; };
  }, [agentProvider]);
  useEffect(() => { setAgentSettings(null); setChangingAgentSettings(false); }, [sessionId]);
  const [showReasoning, setShowReasoning] = useShowReasoning();
  // The TODO list this session works in, and whether its panel is open or hidden.
  const [todoPanel, setTodoPanel] = useTodoPanel();
  const { state: todo, refreshSoon: refreshTodoSoon, select: selectTodoScope } = useTodoList(sessionId);
  // Titles for tool-call labels: each loaded list on its own, the session's by default.
  const todoTitleOf = useMemo(() => todoTitlesByList([todo.snapshot, todo.wider], todo.snapshot?.list), [todo.snapshot, todo.wider]);
  // Ids of the TODO tool calls in the stream that have not answered yet.
  const pendingTodoCalls = useRef(new Set<string>());
  const [outputModalOpen, setOutputModalOpen] = useState(false);
  // The delegation-tree outline beside the chat transcript, and the box the
  // user last jumped to from it (highlighted in its header).
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | undefined>(undefined);
  // Collapse state of the transcript's delegation boxes, owned HERE rather than
  // in each GroupBox, so selecting an outline row can expand a target's
  // ancestors in the same render that sets the selection — the target box is
  // then already mounted when the scroll effect runs. Keyed per session by
  // App.tsx (AgentSessionView is remounted on a session switch), so it resets.
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const toggleGroup = useCallback(
    (key: string) =>
      setCollapsedGroups((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    [],
  );
  // Whether this session has any delegation at all (a subagent run or a workflow
  // step). A plain chat has none, so it gets neither the outline pane nor the
  // Outline toggle — both would be empty. Cheap: just the presence of keys.
  const hasDelegation =
    Object.keys(shared.subagentRuns).length > 0 || Object.keys(shared.stepInfo).length > 0;

  const scrollRef = useRef<HTMLDivElement>(null);

  // react-resizable-panels v4 layout persistence — replicates the former
  // PanelGroup autoSaveId="syndatis.workflowMain". The hook reads/writes the
  // panel sizes to localStorage under this id and hands back the props to
  // wire onto <Group>.
  const { defaultLayout: workflowLayout, onLayoutChanged: onWorkflowLayoutChanged } =
    useDefaultLayout({
      id: 'syndatis.workflowMain',
      storage: layoutStorage as Storage,
    });

  // Separate persisted layout for the chat + project-folder split.
  const { defaultLayout: chatFolderLayout, onLayoutChanged: onChatFolderLayoutChanged } =
    useDefaultLayout({
      id: 'syndatis.chatFolderView',
      storage: layoutStorage as Storage,
    });

  // Seed state from the initial snapshot (or fetch it).
  useEffect(() => {
    let alive = true;
    if (!initialSession) {
      setLoading(true);
      getAgentSession(sessionId)
        .then((s) => {
          if (!alive) return;
          setSession(s);
          dispatchShared({ type: 'seed', snapshot: s });
          dispatch({
            type: 'seed',
            currentState: s.currentState,
            awaitingInput: s.awaitingInput,
            result: s.result,
            status: s.status,
          });
          // Surface a session-level error that arrived before the SSE
          // stream attached (e.g. the workflow has already failed when
          // the user opens it from the sidebar).
          if (s.error) {
            dispatch({ type: 'setError', error: s.error });
          }
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (!alive) return;
          dispatch({
            type: 'setError',
            error: err instanceof Error ? err.message : 'Failed to load session',
          });
          setLoading(false);
        });
    } else {
      dispatchShared({ type: 'seed', snapshot: initialSession });
      dispatch({
        type: 'seed',
        currentState: initialSession.currentState,
        awaitingInput: initialSession.awaitingInput,
        result: initialSession.result,
        status: initialSession.status,
      });
      if (initialSession.error) {
        dispatch({ type: 'setError', error: initialSession.error });
      }
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatchShared, sessionId]);

  // SSE subscription
  useEffect(() => {
    let unsub: (() => void) | undefined;
    let cancelled = false;
    setReplaying(true);
    // The server marks the end of its replay with a `replay_complete` event;
    // failing that (an older server, a dropped stream), a pause in the flow of
    // replayed events ends it too.
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => {
        if (!cancelled) setReplaying(false);
      }, REPLAY_QUIET_MS);
    };
    settle();

    subscribeSession(
      sessionId,
      (event) => {
        if (cancelled) return;
        if ((event as { type?: string }).type === 'replay_complete') {
          if (quiet) clearTimeout(quiet);
          setReplaying(false);
          // It carries the session's status as the replay ends.
          dispatch({ type: 'event', event });
          dispatchShared({ type: 'event', event });
          return;
        }
        settle();
        // The list is not in this stream; a finished TODO call says it moved.
        if (todoCallFinished(pendingTodoCalls.current, event)) refreshTodoSoon();
        if ((event as { type?: string }).type === 'goal_updated') {
          setGoal(((event as { data?: { goal?: ChatGoal | null } }).data?.goal) ?? null);
        }
        dispatch({ type: 'event', event });
        dispatchShared({ type: 'event', event });
      },
      (err) => {
        // EventSource auto-reconnects. Log but don't surface a toast —
        // onError fires on every reconnect attempt and would spam the UI.
        console.warn('[AgentSessionView] SSE error (will auto-reconnect):', err);
      },
      // Finished subagent runs come closed (opened on demand), long results cut.
      { outline: true },
    )
      .then((u) => {
        if (cancelled) u();
        else unsub = u;
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        dispatch({
          type: 'setError',
          error: err instanceof Error ? err.message : 'Failed to subscribe to session',
        });
      });

    return () => {
      cancelled = true;
      if (quiet) clearTimeout(quiet);
      unsub?.();
    };

  }, [dispatchShared, refreshTodoSoon, sessionId]);

  // --- transcript scrolling & truncation --------------------------
  // atBottomRef drives the autoscroll decision (ref: no stale closure);
  // the state twin drives the scroll-to-bottom button's visibility.
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // Huge sessions render only the last TRANSCRIPT_TAIL messages until the
  // user explicitly loads the rest. Reset per session.
  const [showFullTranscript, setShowFullTranscript] = useState(false);
  useEffect(() => {
    setShowFullTranscript(false);
    atBottomRef.current = true;
    setAtBottom(true);
  }, [sessionId]);

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    atBottomRef.current = nearBottom;
    setAtBottom((prev) => (prev === nearBottom ? prev : nearBottom));
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  // Auto-scroll transcript as messages arrive — but ONLY while the user is
  // (near) the bottom. Reading older messages must not be yanked back down
  // by every streamed token.
  useEffect(() => {
    if (atBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [shared.entries.length, shared]);

  // On open: once loaded and the replay has settled, the transcript renders
  // for the first time — snap it to the newest message. Two frames, because
  // the entries (and their async-measured heights: code blocks, markdown)
  // land on the commit after the gate lifts. This fires once per session.
  useEffect(() => {
    if (loading || replaying) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (!el) return;
        el.scrollTop = el.scrollHeight;
        atBottomRef.current = true;
        setAtBottom(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [sessionId, loading, replaying]);

  // Scroll the transcript to the box picked in the outline. `handleOutlineSelect`
  // has already expanded the target's ancestor boxes in the same state update
  // that set `selectedGroupKey` (collapse is controlled here), so the target is
  // mounted in the committed render this effect runs against — no reveal effect
  // to race. Keyed on the selection + session only; the entries array is mutated
  // in place, so it is never a useful dependency and would re-scroll on every token.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !selectedGroupKey) return;
    if (selectedGroupKey === OUTLINE_ROOT_KEY) {
      el.scrollTo({ top: 0 });
      return;
    }
    el
      .querySelector(`[data-group="${CSS.escape(selectedGroupKey)}"]`)
      ?.scrollIntoView({ block: 'start' });
  }, [selectedGroupKey, sessionId]);

  // --- actions ------------------------------------------------------

  // Draft text lives inside ChatComposer (local state) so keystrokes
  // don't re-render this whole component; we only receive the final text.
  const handleSend = useCallback(
    async (text: string, attachments?: SessionAttachment[]): Promise<void> => {
      dispatch({ type: 'setSending', sending: true });
      // The optimistic echo must carry the SAME images/audio the server's
      // `message_user` event will: the shared model settles the echo by
      // matching content AND attachment counts, so a mismatch would leave
      // the bubble pending forever (or settle the wrong one).
      const images = (attachments ?? []).filter((a) => a.mimeType.startsWith('image/'));
      const audio = (attachments ?? []).filter((a) => a.mimeType.startsWith('audio/'));
      const optimisticId = dispatchShared({
        type: 'echo',
        content: text,
        attachments:
          images.length > 0 || audio.length > 0 ? { images, audio } : undefined,
      });
      try {
        await sendSessionMessage(
          sessionId,
          text,
          attachments && attachments.length > 0 ? attachments : undefined,
        );
      } catch (err) {
        if (optimisticId) dispatchShared({ type: 'rollback-echo', id: optimisticId });
        dispatch({
          type: 'setError',
          error: err instanceof Error ? err.message : 'Failed to send message',
        });
        dispatch({ type: 'setSending', sending: false });
        // Rethrown so the composer keeps the draft attachments for a retry;
        // the error itself is already on screen from the dispatch above.
        throw err;
      }
    },
    [dispatchShared, sessionId],
  );

  const [compacting, setCompacting] = useState(false);
  const handleCompact = useCallback(async () => {
    setCompacting(true);
    try {
      await compactSession(sessionId);
      // Result narration (progress lines) and the refreshed badge arrive
      // over the SSE stream — nothing to apply locally.
    } catch (err) {
      dispatch({
        type: 'setError',
        error: err instanceof Error ? err.message : 'Failed to compact context',
      });
    } finally {
      setCompacting(false);
    }
  }, [sessionId]);

  const handleSaveDir = useCallback(async () => {
    const dir = dirDraft.trim();
    if (!dir) return;
    setSavingDir(true);
    setDirError(null);
    try {
      const saved = await setSessionWorkingDirectory(sessionId, dir);
      // Reflect it immediately: the folder browser, the project-context header,
      // and the next turn's tools all read metadata.projectDirectory.
      setSession((prev) =>
        prev ? { ...prev, metadata: { ...(prev.metadata ?? {}), projectDirectory: saved } } : prev,
      );
      setEditingDir(false);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : 'Failed to set the working directory');
    } finally {
      setSavingDir(false);
    }
  }, [dirDraft, sessionId]);

  const handleHumanInputSubmit = async (
    option: string,
    params?: Record<string, unknown>,
  ) => {
    try {
      await provideSessionInput(sessionId, option, params);
      dispatch({ type: 'clearHumanInput' });
    } catch (err) {
      dispatch({
        type: 'setError',
        error: err instanceof Error ? err.message : 'Failed to submit input',
      });
    }
  };

  const handleInterrupt = async () => {
    try {
      await interruptSession(sessionId, 'User interrupt');
    } catch (err) {
      dispatch({
        type: 'setError',
        error: err instanceof Error ? err.message : 'Failed to interrupt',
      });
    }
  };

  const handleResume = async () => {
    try {
      await resumeSession(sessionId);
      // The server emits `workflow_started` on the SSE stream; the
      // reducer flips liveStatus to 'running' from there. No local
      // update needed.
    } catch (err) {
      dispatch({
        type: 'setError',
        error: err instanceof Error ? err.message : 'Failed to resume',
      });
    }
  };

  const handleDelete = async () => {
    if (typeof window !== 'undefined' && !window.confirm('Delete this session? History will be lost.')) {
      return;
    }
    try {
      await deleteAgentSession(sessionId);
      onClosed?.(sessionId);
    } catch (err) {
      dispatch({
        type: 'setError',
        error: err instanceof Error ? err.message : 'Failed to delete session',
      });
    }
  };

  // --- render helpers ---------------------------------------------

  const typeBadgeClass = useMemo(() => {
    if (!session) return styles.badgeChat;
    if (session.type === 'workflow') return styles.badgeWorkflow;
    return styles.badgeChat;
  }, [session]);

  // Effective status: prefer the live status maintained by the
  // session-event reducer over the SessionSnapshot's `status` field.
  // The snapshot is fetched once at mount and never refreshed, so
  // without this fall-through the badge stays on whatever the
  // snapshot said the moment the user opened the session — typically
  // `running`, even after the workflow completes.
  const effectiveStatus = state.liveStatus ?? session?.status ?? 'idle';

  const statusBadgeClass = useMemo(() => {
    if (effectiveStatus === 'running') return styles.statusRunning;
    if (effectiveStatus === 'waiting-input') return styles.statusWaitingInput;
    if (effectiveStatus === 'completed') return styles.statusCompleted;
    if (effectiveStatus === 'error') return styles.statusError;
    if (effectiveStatus === 'interrupted') return styles.statusInterrupted;
    return styles.statusIdle;
  }, [effectiveStatus]);

  // What the chat's directory has published, for the header's Deliverables
  // button: looked up on opening and again whenever a turn ends.
  const hasDirectory = session?.type === 'chat'
    && typeof (session.metadata as { projectDirectory?: unknown } | undefined)?.projectDirectory === 'string';
  useEffect(() => {
    if (!hasDirectory || effectiveStatus === 'running') return;
    let current = true;
    listDeliverables(sessionId)
      .then((res) => { if (current) setDeliverableCount(new Set(res.entries.map((e) => e.path.split('/')[0])).size); })
      .catch(() => { if (current) setDeliverableCount(null); });
    return () => { current = false; };
  }, [sessionId, hasDirectory, effectiveStatus]);

  useEffect(() => {
    if (folderViewOpen && folderDeliverables && !loading && !replaying) {
      folderTabRefs.current[folderTab]?.focus();
    }
  }, [folderViewOpen, folderDeliverables, folderTab, loading, replaying]);

  if (loading || replaying) {
    return <div className={styles.loadingContainer}>Loading session…</div>;
  }

  if (!session) {
    return <div className={styles.loadingContainer}>Session not found.</div>;
  }

  const workflowConfig = (session.metadata as any)?.workflowConfig ?? null;
  const isWorkflow = session.type === 'workflow';
  // Iterative workflows are driven from the chat composer (each message is
  // one iteration), delivered via WorkflowSession.sendMessage. They show the
  // free-text box when it's the user's turn (awaiting input) rather than the
  // structured human-input form.
  const isIterative = (session.metadata as any)?.iterative === true;
  // Chat sessions carry their project directory in metadata; when present
  // the folder-view panel can browse it.
  const projectDir =
    session.type === 'chat' && typeof (session.metadata as any)?.projectDirectory === 'string'
      ? ((session.metadata as any).projectDirectory as string)
      : null;
  const showInput = (session.type === 'chat' && !state.awaitingInput) || (isIterative && state.awaitingInput);
  const showHumanInputForm = !isIterative && state.awaitingInput && state.humanInput;
  // Iterative workflows are a chat experience: render the chat transcript +
  // composer (like a persona chat), NOT the workflow graph/inspector view.
  // Only true (non-iterative) workflows get the workflow-graph layout.
  const showWorkflowView = isWorkflow && !isIterative;
  // Show Files and Deliverables open the folder panel in their mode; the one showing closes it.
  const toggleFolder = (deliverables: boolean) => {
    if (folderViewOpen && folderDeliverables === deliverables) {
      setFolderViewOpen(false);
      return;
    }
    setFolderDeliverables(deliverables);
    writeDeliverablesOnly(deliverables);
    setFolderViewOpen(true);
  };

  return (
    <div className={styles.container}>
      <div className={styles.topBar}>
        <ProjectDashboardLink session={session} onOpenProject={onOpenProject} />
        <span className={`${styles.badge} ${typeBadgeClass}`}>{session.metadata?.externalProvider === 'claude-code' ? 'Claude Code' : session.metadata?.externalProvider === 'codex' ? 'Codex' : session.metadata?.coordinator ? 'Coordinator' : session.type}</span>
        <span className={styles.title}>
          {session.title ??
            (session.type === 'chat' ? 'Chat session' : session.id.slice(0, 8))}
        </span>
        {(session.type !== 'chat' || !!session.metadata?.externalProvider) && (
          <span className={`${styles.statusBadge} ${statusBadgeClass}`}>{effectiveStatus}</span>
        )}
        {session.type === 'chat' && !session.metadata?.externalProvider && !session.metadata?.parentSessionId && (
          <GoalControl sessionId={session.id} goal={effectiveGoal} onChange={setGoal} />
        )}
        {state.tokenUsage && (() => {
          const tu = state.tokenUsage;
          // Compact format: "12,345 / 120,000 tk (10%)" when we know
          // the ceiling, "12,345 tk" when we don't. The badge colour
          // shades from neutral → amber → red as usage rises so the
          // user can clock context pressure at a glance without
          // reading the digits.
          const total = tu.totalTokens.toLocaleString();
          const max = tu.maxContextSize != null ? tu.maxContextSize.toLocaleString() : null;
          const pct = tu.percentage;
          const label =
            max != null && pct != null
              ? `${total} / ${max} tk (${pct.toFixed(0)}%)`
              : `${total} tk`;
          const tone =
            pct == null
              ? styles.tokenBadgeNeutral
              : pct >= 90
                ? styles.tokenBadgeDanger
                : pct >= 70
                  ? styles.tokenBadgeWarn
                  : styles.tokenBadgeNeutral;
          const title =
            `Input ${tu.inputTokens.toLocaleString()} · Output ${tu.outputTokens.toLocaleString()}` +
            (tu.model ? ` · ${tu.model}` : '') +
            ` · updated ${new Date(tu.updatedAt).toLocaleTimeString()}`;
          return (
            <span className={`${styles.tokenBadge} ${tone}`} title={title}>
              {label}
            </span>
          );
        })()}
        {session.type === 'chat' && !session.metadata?.externalProvider && (
          <button
            className={`${styles.compactButton} ${compacting ? styles.compactButtonBusy : ''}`}
            onClick={handleCompact}
            disabled={compacting || state.sending}
            title="Compact the conversation context now (older turns are summarised to free up the window)"
            aria-label="Compact context"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        {isWorkflow && state.workflowOutput && (
          <button
            className={styles.barButton}
            onClick={() => setOutputModalOpen(true)}
            title="View the workflow's final output (declared outputParameters)"
          >
            Output
          </button>
        )}
        {showWorkflowView && (
          <button
            className={styles.barButton}
            onClick={() => setSidePanelOpen((o) => !o)}
            title="Toggle the workflow inspector (state, memory, params) on the right"
          >
            {sidePanelOpen ? 'Hide Inspector' : 'Show Inspector'}
          </button>
        )}
        {!showWorkflowView && hasDelegation && (
          <button
            className={styles.barButton}
            onClick={() => setOutlineOpen((o) => !o)}
            title="Show or hide the delegation tree"
          >
            Outline
          </button>
        )}
        <button
          className={styles.barButton}
          onClick={() => setTodoPanel(todoPanel === 'hidden' ? 'open' : 'hidden')}
          aria-pressed={todoPanel !== 'hidden'}
          title={todoPanel === 'hidden'
            ? 'Show the TODO panel: the plan this session works from'
            : 'Hide the TODO panel. It stays hidden until you show it again.'}
        >
          {todoPanel === 'hidden'
            ? `Show TODO${todo.snapshot?.counts.open ? ` (${todo.snapshot.counts.open})` : ''}`
            : 'Hide TODO'}
        </button>
        <button
          className={styles.barButton}
          onClick={() => setShowReasoning(!showReasoning)}
          title={showReasoning
            ? 'Hide model reasoning content (the thinking indicator stays visible)'
            : 'Show model reasoning content'}
        >
          {showReasoning ? 'Hide Reasoning' : 'Show Reasoning'}
        </button>
        {projectDir && (
          <button
            className={styles.barButton}
            onClick={() => toggleFolder(false)}
            title="Toggle the project folder browser beside the chat"
          >
            {folderViewOpen && !folderDeliverables ? 'Hide Files' : 'Show Files'}
          </button>
        )}
        {projectDir && (
          <button
            className={styles.barButton}
            onClick={() => toggleFolder(true)}
            aria-expanded={folderViewOpen && folderDeliverables}
            aria-controls={`${folderTabsId}-panel`}
            title="Files the agents published for you (reports, pages, PDFs): preview them here, or copy a link that opens without signing in"
          >
            {folderViewOpen && folderDeliverables
              ? 'Hide Deliverables'
              : `Deliverables${deliverableCount ? ` (${deliverableCount})` : ''}`}
          </button>
        )}
        {session.type === 'chat' && !session.metadata?.externalProvider && (() => {
          const connectionId = movedTo?.connectionId ?? (session.metadata as { connectionId?: string } | undefined)?.connectionId;
          const model = movedTo ? movedTo.model : session.metadata?.model;
          return (
            <button
              className={styles.barButton}
              onClick={() => setSwitchingConnection((v) => !v)}
              title={`Runs on ${connectionId ?? 'its connection'}${model ? ` · ${model}` : ''}. Move it to another connection, also while it runs.`}
            >
              {switchingConnection ? 'Cancel Connection' : 'Change Connection'}
            </button>
          );
        })()}
        {agentProvider && (() => {
          const meta = (session.metadata ?? {}) as { model?: string; effort?: string };
          const label = runsOnLabel(agentProvider, agentSettings ? agentSettings.model : meta.model, agentSettings ? agentSettings.effort : meta.effort, agentCatalog);
          return (
            <button
              className={styles.barButton}
              onClick={() => setChangingAgentSettings((v) => !v)}
              aria-expanded={changingAgentSettings}
              title={`Runs on ${label}. Change the model or the effort; the change applies from the next turn.`}
            >
              {changingAgentSettings ? 'Cancel Model' : label}
            </button>
          );
        })()}
        {session.type === 'chat' && !session.metadata?.externalProvider && (
          <button
            className={styles.barButton}
            onClick={() => { setDirDraft(projectDir ?? ''); setDirError(null); setEditingDir((v) => !v); }}
            title={projectDir ? `Working directory: ${projectDir}` : 'Set the working directory for this chat'}
          >
            {editingDir ? 'Cancel Dir' : 'Change Dir'}
          </button>
        )}
        {(() => {
          // Workflow sessions: replace Interrupt with Resume whenever
          // the run isn't actively progressing. 'running' and
          // 'waiting-input' (the workflow is still considered live —
          // just blocked on a HITL prompt) keep the Interrupt button.
          // Every other status (interrupted, error, idle, completed,
          // paused) shows Resume — the server's resumeWorkflow path
          // rejects 'completed'/'running' anyway, so 'completed'
          // sessions get a disabled button that explains why.
          const isWorkflow = session?.type === 'workflow';
          const isLive = effectiveStatus === 'running' || effectiveStatus === 'waiting-input';
          if (isWorkflow && !isLive) {
            const resumable = effectiveStatus !== 'completed';
            return (
              <button
                className={styles.barButton}
                onClick={handleResume}
                disabled={!resumable}
                title={
                  resumable
                    ? 'Resume the workflow from where it was last running'
                    : 'Completed workflows cannot be resumed'
                }
              >
                Resume
              </button>
            );
          }
          // Chat sessions interrupt via the send/stop button next to the
          // composer (see the input area), so no top-bar Interrupt here.
          if (session?.type === 'chat' && (!session.metadata?.externalProvider || !isLive)) return null;
          return (
            <button className={styles.barButton} onClick={handleInterrupt} title="Interrupt">
              Interrupt
            </button>
          );
        })()}
        <button
          className={`${styles.barButton} ${styles.barButtonDanger}`}
          onClick={handleDelete}
          title="Delete"
        >
          Delete
        </button>
      </div>
      {switchingConnection && session.type === 'chat' && !session.metadata?.externalProvider && (
        <ConnectionSwitcher
          sessionId={session.id}
          connectionId={movedTo?.connectionId ?? (session.metadata as { connectionId?: string } | undefined)?.connectionId}
          running={effectiveStatus === 'running' || effectiveStatus === 'waiting-input'}
          onSwitched={(to) => { setMovedTo(to); setSwitchingConnection(false); }}
          onCancel={() => setSwitchingConnection(false)}
        />
      )}
      {changingAgentSettings && agentProvider && (
        <AgentSettingsSwitcher
          sessionId={session.id}
          provider={agentProvider}
          model={agentSettings ? agentSettings.model : (session.metadata as { model?: string } | undefined)?.model}
          effort={agentSettings ? agentSettings.effort : (session.metadata as { effort?: string } | undefined)?.effort}
          catalog={agentCatalog}
          running={effectiveStatus === 'running' || effectiveStatus === 'waiting-input'}
          onChanged={(to) => { setAgentSettings(to); setChangingAgentSettings(false); }}
          onCancel={() => setChangingAgentSettings(false)}
        />
      )}
      {editingDir && session.type === 'chat' && !session.metadata?.externalProvider && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '8px 12px',
            borderBottom: '1px solid var(--border-color)',
            background: 'var(--bg-primary)',
          }}
        >
          <label style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Working directory — the chat&apos;s file &amp; shell tools run here (applies to your next message)
          </label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <DirectoryPicker value={dirDraft} onChange={setDirDraft} placeholder="/path/to/project" />
            </div>
            <button
              className={styles.barButton}
              onClick={() => void handleSaveDir()}
              disabled={savingDir || !dirDraft.trim() || effectiveStatus === 'running'}
              title={effectiveStatus === 'running' ? 'Wait for the current turn to finish' : 'Save the working directory'}
            >
              {savingDir ? 'Saving…' : 'Save'}
            </button>
          </div>
          {dirError && <div style={{ color: 'var(--error)', fontSize: 12 }}>{dirError}</div>}
        </div>
      )}

      {state.error && (
        <div className={styles.errorBanner} role="alert">
          <span>{state.error}</span>
          <button
            onClick={() => dispatch({ type: 'setError', error: null })}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      )}

      <div className={styles.body}>
        {showWorkflowView ? (
          <Group
            orientation="horizontal"
            className={styles.workflowMain}
            defaultLayout={workflowLayout}
            onLayoutChanged={onWorkflowLayoutChanged}
          >
            <Panel id="workflowGraph" defaultSize={28} minSize={15} className={styles.workflowPanel}>
              <div className={styles.workflowGraphArea}>
                <WorkflowGraphView
                  config={workflowConfig}
                  currentState={state.currentState}
                  visitedStates={state.visitedStates}
                />
              </div>
            </Panel>
            <Separator className={styles.workflowResizeHandle} />
            <Panel id="workflowMain" defaultSize={45} minSize={20} className={styles.workflowPanel}>
              <div className={styles.workflowMiddleColumn}>
                <div className={styles.workflowLogArea}>
                  <ExecutionLog messages={state.execLog} />
                </div>
                {showHumanInputForm && state.humanInput && (
                  <div className={styles.workflowInputArea}>
                    <HumanInputForm request={state.humanInput} onSubmit={handleHumanInputSubmit} />
                  </div>
                )}
              </div>
            </Panel>
            {sidePanelOpen && (
              <>
                <Separator className={styles.workflowResizeHandle} />
                <Panel id="workflowInspector" defaultSize={27} minSize={15} className={styles.workflowPanel}>
                  <div className={styles.workflowInspector}>
                    <div className={styles.workflowInspectorSection}>
                      <div className={styles.workflowInspectorHeader}>
                        <span>Current state</span>
                      </div>
                      <div className={styles.workflowInspectorBody}>
                        <code>{state.currentState ?? '(none)'}</code>
                        {state.tokenUsage && (() => {
                          // Mirror the top-bar badge inside the inspector
                          // so context pressure is visible without
                          // hunting for the small chip in the header.
                          // Same label / tone rules as the top-bar
                          // version — kept inline rather than extracted
                          // so a future refactor that drops the header
                          // chip won't leave dead helpers behind.
                          const tu = state.tokenUsage;
                          const total = tu.totalTokens.toLocaleString();
                          const max =
                            tu.maxContextSize != null
                              ? tu.maxContextSize.toLocaleString()
                              : null;
                          const pct = tu.percentage;
                          const label =
                            max != null && pct != null
                              ? `${total} / ${max} tk (${pct.toFixed(0)}%)`
                              : `${total} tk`;
                          const tone =
                            pct == null
                              ? styles.tokenBadgeNeutral
                              : pct >= 90
                                ? styles.tokenBadgeDanger
                                : pct >= 70
                                  ? styles.tokenBadgeWarn
                                  : styles.tokenBadgeNeutral;
                          const title =
                            `Input ${tu.inputTokens.toLocaleString()} · Output ${tu.outputTokens.toLocaleString()}` +
                            (tu.model ? ` · ${tu.model}` : '') +
                            ` · updated ${new Date(tu.updatedAt).toLocaleTimeString()}`;
                          return (
                            <div
                              className={styles.workflowInspectorTokenRow}
                              title={title}
                            >
                              <span className={styles.workflowInspectorTokenLabel}>
                                Context
                              </span>
                              <span className={`${styles.tokenBadge} ${tone}`}>
                                {label}
                              </span>
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                    <div className={styles.workflowInspectorSection}>
                      <div className={styles.workflowInspectorHeader}>
                        <span>Workflow memory</span>
                        <span className={styles.workflowInspectorCount}>
                          {Object.keys(state.memory).length}
                        </span>
                      </div>
                      <div className={styles.workflowInspectorBody}>
                        {Object.keys(state.memory).length === 0 ? (
                          <div className={styles.workflowInspectorEmpty}>(empty)</div>
                        ) : (
                          <dl className={styles.workflowKvList}>
                            {Object.entries(state.memory).map(([k, v]) => (
                              <React.Fragment key={k}>
                                <dt>{k}</dt>
                                <dd>
                                  <details>
                                    <summary>
                                      {v.length > 60 ? v.slice(0, 60) + '…' : v}
                                    </summary>
                                    <pre>{v}</pre>
                                  </details>
                                </dd>
                              </React.Fragment>
                            ))}
                          </dl>
                        )}
                      </div>
                    </div>
                    <div className={styles.workflowInspectorSection}>
                      <div className={styles.workflowInspectorHeader}>
                        <span>State params</span>
                        <span className={styles.workflowInspectorCount}>
                          {Object.keys(state.stateParams).length}
                        </span>
                      </div>
                      <div className={styles.workflowInspectorBody}>
                        {Object.keys(state.stateParams).length === 0 ? (
                          <div className={styles.workflowInspectorEmpty}>(empty)</div>
                        ) : (
                          <dl className={styles.workflowKvList}>
                            {Object.entries(state.stateParams).map(([k, v]) => {
                              const text =
                                typeof v === 'string'
                                  ? v
                                  : JSON.stringify(v, null, 2);
                              return (
                                <React.Fragment key={k}>
                                  <dt>{k}</dt>
                                  <dd>
                                    <details>
                                      <summary>
                                        {text.length > 60 ? text.slice(0, 60) + '…' : text}
                                      </summary>
                                      <pre>{text}</pre>
                                    </details>
                                  </dd>
                                </React.Fragment>
                              );
                            })}
                          </dl>
                        )}
                      </div>
                    </div>
                  </div>
                </Panel>
              </>
            )}
          </Group>
        ) : folderViewOpen && projectDir ? (
          <Group
            orientation="horizontal"
            className={styles.workflowMain}
            defaultLayout={chatFolderLayout}
            onLayoutChanged={onChatFolderLayoutChanged}
          >
            <Panel id="chatMain" defaultSize={68} minSize={30} className={styles.workflowPanel}>
              {renderChatMain()}
            </Panel>
            <Separator className={styles.workflowResizeHandle} />
            <Panel id="chatFolder" defaultSize={32} minSize={15} className={styles.workflowPanel}>
              <div id={`${folderTabsId}-panel`} className={styles.folderPanel}>
                {folderDeliverables && (
                  <div role="tablist" aria-label="Session files" className={styles.folderTabs}>
                    {(['deliverables', 'artifacts'] as const).map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        role="tab"
                        id={`${folderTabsId}-${tab}-tab`}
                        aria-controls={`${folderTabsId}-${tab}`}
                        aria-selected={folderTab === tab}
                        tabIndex={folderTab === tab ? 0 : -1}
                        ref={(element) => { folderTabRefs.current[tab] = element; }}
                        className={styles.folderTab}
                        onClick={() => setFolderTab(tab)}
                        onKeyDown={(event) => {
                          let next: typeof folderTab;
                          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                            next = tab === 'deliverables' ? 'artifacts' : 'deliverables';
                          } else if (event.key === 'Home') next = 'deliverables';
                          else if (event.key === 'End') next = 'artifacts';
                          else return;
                          event.preventDefault();
                          setFolderTab(next);
                          folderTabRefs.current[next]?.focus();
                        }}
                      >
                        {tab === 'deliverables' ? 'Deliverables' : `Artifacts${artifactCount !== null ? ` (${artifactCount})` : ''}`}
                      </button>
                    ))}
                  </div>
                )}
                <div
                  role={folderDeliverables ? 'tabpanel' : undefined}
                  id={`${folderTabsId}-deliverables`}
                  aria-labelledby={folderDeliverables ? `${folderTabsId}-deliverables-tab` : undefined}
                  tabIndex={folderDeliverables ? 0 : undefined}
                  hidden={folderDeliverables && folderTab !== 'deliverables'}
                  className={styles.folderTabPanel}
                >
                  <ProjectFolderView
                    root={projectDir}
                    sessionId={sessionId}
                    deliverablesOnly={folderDeliverables}
                    onDeliverablesOnlyChange={setFolderDeliverables}
                  />
                </div>
                {folderDeliverables && (
                  <div
                    role="tabpanel"
                    id={`${folderTabsId}-artifacts`}
                    aria-labelledby={`${folderTabsId}-artifacts-tab`}
                    tabIndex={0}
                    hidden={folderTab !== 'artifacts'}
                    className={`${styles.folderTabPanel} ${styles.folderArtifacts}`}
                  >
                    {folderTab === 'artifacts' && (
                      <RecentArtifacts
                        projectId={typeof session.metadata?.projectId === 'string' ? session.metadata.projectId : 'general'}
                        taskId={typeof session.metadata?.taskId === 'string' ? session.metadata.taskId : undefined}
                        onCountChange={setArtifactCount}
                      />
                    )}
                  </div>
                )}
              </div>
            </Panel>
          </Group>
        ) : (
          renderChatMain()
        )}
        <TodoPanel state={todo} preference={todoPanel} onPreferenceChange={setTodoPanel} onSelectScope={selectTodoScope} />
      </div>
      {/* Completion banner — shows once the workflow's terminal state
          has produced an output. Renders below the body, above
          whatever input area would otherwise sit there. Persists for
          the lifetime of the session view; the user dismisses it by
          clicking the banner button (or by viewing the output, which
          auto-dismisses). */}
      {isWorkflow && state.workflowOutput && !outputModalOpen && (
        <div className={styles.completionBanner}>
          <span className={styles.completionBannerIcon}>✓</span>
          <span className={styles.completionBannerText}>
            {state.workflowOutput.successMessage ?? 'Workflow complete — output ready.'}
          </span>
          <button
            type="button"
            className={styles.completionBannerButton}
            onClick={() => setOutputModalOpen(true)}
          >
            View output
          </button>
        </div>
      )}
      {outputModalOpen && state.workflowOutput && (
        <WorkflowOutputModal
          output={state.workflowOutput.output}
          successMessage={state.workflowOutput.successMessage}
          raw={state.workflowOutput.raw}
          onClose={() => setOutputModalOpen(false)}
        />
      )}
    </div>
  );

  function renderChatMain() {
    const TRANSCRIPT_TAIL = 100;
    // `clearStaleNotices` and `dismissNotice` only mark ids in `state.dismissed`
    // — filtering is the renderer's job, which every other surface does via
    // this helper. Without it a stale "run stopped" notice never clears.
    const allEntries = sharedVisibleEntries(shared);
    const hiddenCount = showFullTranscript
      ? 0
      : Math.max(0, allEntries.length - TRANSCRIPT_TAIL);
    const visibleEntries = hiddenCount > 0 ? allEntries.slice(-TRANSCRIPT_TAIL) : allEntries;
    // The outline is built from the SAME entries the transcript renders, so
    // every outline row has a box on screen to scroll to. `hasGroupBoxes` is
    // whether the CURRENTLY VISIBLE (tail-capped) slice has any delegation box —
    // it gates only the "Main chat" caption. The outline pane itself is gated by
    // `hasDelegation`, computed over the whole session above.
    const hasGroupBoxes = buildTree(shared, visibleEntries).some((n) => n.kind === 'group');
    const rootLabel =
      session?.title ?? sessionKindLabel(shared.sessionType, shared.iterative);
    // Selecting a row expands every ancestor box of the target in the SAME state
    // update (so the box is mounted in the next committed render) and records the
    // selection; a useEffect keyed on the selection then does the scroll.
    const handleOutlineSelect = (key: string) => {
      if (key !== OUTLINE_ROOT_KEY) {
        setCollapsedGroups((prev) => {
          const next = new Set(prev);
          for (const ancestor of ancestorKeys(key)) next.delete(ancestor);
          return next;
        });
      }
      setSelectedGroupKey(key);
    };
    return (
        <div className={styles.main}>
          <div className={styles.chatWithOutline}>
            {outlineOpen && hasDelegation && (
              <aside className={styles.outline}>
                <OutlineTree
                  state={shared}
                  entries={visibleEntries}
                  rootLabel={rootLabel}
                  selectedKey={selectedGroupKey}
                  onSelect={handleOutlineSelect}
                />
              </aside>
            )}
            <div
              className={styles.transcript}
              ref={scrollRef}
              data-testid="transcript"
              onScroll={handleTranscriptScroll}
            >
              {hiddenCount > 0 && (
                <button
                  className={styles.loadEarlier}
                  onClick={() => setShowFullTranscript(true)}
                >
                  Load the {hiddenCount.toLocaleString()} earlier message
                  {hiddenCount === 1 ? '' : 's'} of this session
                </button>
              )}
              {allEntries.length === 0 ? (
                <div className={styles.emptyTranscript}>
                  {session?.type === 'chat'
                    ? 'Start the conversation below.'
                    : 'Waiting for session activity…'}
                </div>
              ) : (
                <>
                  {/* Nesting comes from each entry's group path, so a sub-workflow's
                      or subagent's work folds into its own box here rather than being
                      threaded into a tool call by the desktop reducer. The "Main chat"
                      caption (when there is a delegation box to tell apart) is placed
                      by TranscriptTree, on the first un-nested turn rather than ahead
                      of a leading delegation box on a tail-capped run. */}
                  <SessionIdContext.Provider value={session?.id}>
                  <TodoTitlesContext.Provider value={todoTitleOf}>
                  <TranscriptTree
                    state={shared}
                    entries={visibleEntries}
                    selectedKey={selectedGroupKey}
                    collapsedGroups={collapsedGroups}
                    onToggle={toggleGroup}
                    mainChatLabel={hasGroupBoxes ? 'Main chat' : undefined}
                    renderEntry={(entry) => (
                      <SharedEntryRow key={entry.id} entry={entry} showReasoning={showReasoning} onOpenSession={onOpenSession} />
                    )}
                  />
                  </TodoTitlesContext.Provider>
                  </SessionIdContext.Provider>
                </>
              )}
            </div>
          </div>

          {!atBottom && (
            <button
              className={styles.scrollToBottom}
              onClick={scrollToBottom}
              title="Scroll to the newest message"
              aria-label="Scroll to newest message"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M3 6l5 5 5-5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}

          {/* Iterative sessions run in the chat window but still do real
              multi-step work. Surface the activity feed (state changes +
              tool calls, each labelled with the model's own wfDescription
              from descriptive mode) so the user can see what the council is
              doing between their request and the final answer. */}
          {isIterative && state.execLog.length > 0 && (
            <div className={styles.iterativeActivity}>
              <ExecutionLog messages={state.execLog} />
            </div>
          )}

          {showHumanInputForm && state.humanInput && (
            <HumanInputForm request={state.humanInput} onSubmit={handleHumanInputSubmit} />
          )}

          {showInput && (
            <ChatComposer
              sending={state.sending}
              onSend={handleSend}
              onInterrupt={handleInterrupt}
              initialText={
                typeof (session?.metadata as any)?.pendingUserMessage === 'string'
                  ? ((session!.metadata as any).pendingUserMessage as string)
                  : undefined
              }
            />
          )}
        </div>
    );
  }
};

export default AgentSessionView;
