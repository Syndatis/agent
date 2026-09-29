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
  initialState as initialSharedState,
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
  type ViewState as SharedViewState,
} from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';


import { useShowReasoning } from '../hooks/useShowReasoning';
import {
  SessionEvent,
  SessionSnapshot,
  compactSession,
  deleteAgentSession,
  getAgentSession,
  interruptSession,
  resumeSession,
  provideSessionInput,
  sendSessionMessage,
  setSessionWorkingDirectory,
  subscribeSession,
} from '../lib/api';


import styles from './AgentSessionView.module.css';
import DirectoryPicker from './DirectoryPicker';
import ExecutionLog from './ExecutionLog';
import Message, { MessageTextBlock, ThinkingBlock } from './Message';
import ProjectDashboardLink from './ProjectDashboardLink';
import ProjectFolderView from './ProjectFolderView';
import {
  SessionViewState,
  applySessionEvent,
  initialSessionViewState,
  seedSessionViewState,
} from './sessionEventReducer';
import SessionLaunchNotice from './SessionLaunchNotice';
import TranscriptTree from './TranscriptTree';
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
  | { type: 'echo'; content: string }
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
      return { state, optimisticId: pushOptimisticUser(state, action.content) };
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
const ChatComposer: React.FC<{
  sending: boolean;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  /**
   * Pre-fill for the draft: a trailing user message the server stripped
   * on resume (its turn never ran). Applied once, and only while the
   * draft is still empty — never clobbers what the user is typing.
   */
  initialText?: string;
}> = React.memo(({ sending, onSend, onInterrupt, initialText }) => {
  const [text, setText] = useState('');
  useEffect(() => {
    if (initialText) setText((cur) => (cur ? cur : initialText));
     
  }, [initialText]);

  const send = () => {
    const t = text.trim();
    if (!t || sending) return;
    setText('');
    onSend(t);
  };

  return (
    <div className={styles.inputArea}>
      <textarea
        className={styles.textarea}
        placeholder="Type a message… (Ctrl/Cmd+Enter to send)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            send();
          }
        }}
        disabled={sending}
        data-testid="chat-input"
      />
      <div className={styles.inputRow}>
        <span className={styles.hint}>Ctrl/Cmd+Enter to send</span>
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
            onClick={send}
            disabled={text.trim() === ''}
            data-testid="send-button"
          >
            Send
          </button>
        )}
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
const SharedEntryRow: React.FC<{
  entry: SharedEntry;
  showReasoning: boolean;
  onOpenSession?: (sessionId: string) => void;
}> = ({ entry, showReasoning, onOpenSession }) => {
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
    return (
      <div data-testid="msg-user">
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
  const statusText =
    call.status === 'pending' ? 'running…' : call.status === 'error' ? 'error' : 'done';
  return (
    <>
      <SessionLaunchNotice call={call} onOpenSession={onOpenSession} />
      <div className={styles.toolPanel}>
        <div className={styles.toolPanelHeader} onClick={() => setExpanded((e) => !e)}>
          <span>{expanded ? '▾' : '▸'}</span>
          <span className={styles.toolPanelName}>{call.name}</span>
          <span className={styles.toolPanelStatus}>{statusText}</span>
        </div>
        {expanded && (
          <div className={styles.toolPanelBody}>
            <span className={styles.toolPanelLabel}>arguments</span>
            {formatToolArgs(call.args) || '(none)'}
            {call.result !== undefined && !isDelegatingCall && (
              <>
                <span className={styles.toolPanelLabel}>result</span>
                {formatToolArgs(call.result)}
              </>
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

const AgentSessionView: React.FC<AgentSessionViewProps> = ({
  sessionId,
  session: initialSession,
  onClosed,
  onOpenSession,
  onOpenProject,
}) => {
  const [session, setSession] = useState<SessionSnapshot | null>(initialSession ?? null);
  const [loading, setLoading] = useState(!initialSession);
  const [state, dispatch] = useReducer(reducer, initialSessionViewState());
  // The transcript is rendered from this one; `state` still drives the
  // inspector panes. Both are fed the same events, from the same places.
  const [shared, dispatchShared] = useSharedTranscript();
  const [sidePanelOpen, setSidePanelOpen] = useState(true);
  const [folderViewOpen, setFolderViewOpen] = useState(false);
  // Editable working directory (chat sessions): where the file/shell tools run.
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState('');
  const [savingDir, setSavingDir] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [showReasoning, setShowReasoning] = useShowReasoning();
  const [outputModalOpen, setOutputModalOpen] = useState(false);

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

    subscribeSession(
      sessionId,
      (event) => {
        if (cancelled) return;
        dispatch({ type: 'event', event });
        dispatchShared({ type: 'event', event });
      },
      (err) => {
        // EventSource auto-reconnects. Log but don't surface a toast —
        // onError fires on every reconnect attempt and would spam the UI.
        console.warn('[AgentSessionView] SSE error (will auto-reconnect):', err);
      },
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
      unsub?.();
    };
     
  }, [dispatchShared, sessionId]);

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

  // --- actions ------------------------------------------------------

  // Draft text lives inside ChatComposer (local state) so keystrokes
  // don't re-render this whole component; we only receive the final text.
  const handleSend = useCallback(
    async (text: string) => {
      dispatch({ type: 'setSending', sending: true });
      const optimisticId = dispatchShared({ type: 'echo', content: text });
      try {
        await sendSessionMessage(sessionId, text);
      } catch (err) {
        if (optimisticId) dispatchShared({ type: 'rollback-echo', id: optimisticId });
        dispatch({
          type: 'setError',
          error: err instanceof Error ? err.message : 'Failed to send message',
        });
        dispatch({ type: 'setSending', sending: false });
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

  if (loading) {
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
            onClick={() => setFolderViewOpen((o) => !o)}
            title="Toggle the project folder browser beside the chat"
          >
            {folderViewOpen ? 'Hide Files' : 'Show Files'}
          </button>
        )}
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
              <ProjectFolderView root={projectDir} sessionId={sessionId} />
            </Panel>
          </Group>
        ) : (
          renderChatMain()
        )}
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
    return (
        <div className={styles.main}>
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
              /* Nesting comes from each entry's group path, so a sub-workflow's
                 or subagent's work folds into its own box here rather than being
                 threaded into a tool call by the desktop reducer. */
              <TranscriptTree
                state={shared}
                entries={visibleEntries}
                renderEntry={(entry) => (
                  <SharedEntryRow key={entry.id} entry={entry} showReasoning={showReasoning} onOpenSession={onOpenSession} />
                )}
              />
            )}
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
