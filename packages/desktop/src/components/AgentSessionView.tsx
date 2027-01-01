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

import AccountTree from '@mui/icons-material/AccountTree';
import Checklist from '@mui/icons-material/Checklist';
import Delete from '@mui/icons-material/Delete';
import DriveFileMove from '@mui/icons-material/DriveFileMove';
import Folder from '@mui/icons-material/Folder';
import Inventory2 from '@mui/icons-material/Inventory2';
import ManageSearch from '@mui/icons-material/ManageSearch';
import Memory from '@mui/icons-material/Memory';
import Output from '@mui/icons-material/Output';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Psychology from '@mui/icons-material/Psychology';
import RestartAlt from '@mui/icons-material/RestartAlt';
import Stop from '@mui/icons-material/Stop';
import SwapHoriz from '@mui/icons-material/SwapHoriz';
import {
  applyEvent as applySharedEvent,
  describeToolCall,
  initialState as initialSharedState,
  mergeSnapshot,
  parseWorkflowResult,
  pushOptimisticUser,
  removeOptimisticUser,
  visibleEntries as sharedVisibleEntries,
  type Entry as SharedEntry,
  type HumanInputOption,
  type HumanInputRequest,
  type SessionEventLike,
  type ToolCallEntry as SharedToolCallEntry,
  type SessionSnapshotLike,
  type ChatGoal,
  type DeliveryMode,
  type QueuedMessage,
  type SessionAttachment,
  type TokenUsage,
  type ViewState as SharedViewState,
  chatHasGoal,
  goalAgentOf,
  isCodingProvider,
  sessionKindLabel,
  todoCallList,
  todoTitlesByList,
} from '@syndatis-agent/session-view';
import { senderLabel, todoCallFinished } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';


import { useExecutorModels } from '../hooks/useExecutorModels';
import { useRunSteps } from '../hooks/useRunSteps';
import { useShowReasoning } from '../hooks/useShowReasoning';
import { useTodoList } from '../hooks/useTodoList';
import { useTodoPanel } from '../hooks/useTodoPanel';
import { useWholeToolPayload } from '../hooks/useWholeToolPayload';
import { agentName, runsOnLabel } from '../lib/agent-labels';
import {
  SessionEvent,
  SessionSnapshot,
  cancelQueuedMessage,
  compactSession,
  deleteAgentSession,
  getAgentSession,
  getEarlierEvents,
  interruptSession,
  listDeliverables,
  resumeSession,
  provideSessionInput,
  sendSessionMessage,
  setSessionWorkingDirectory,
  subscribeSession,
} from '../lib/api';
import { ACCEPTED_AUDIO_TYPES, ACCEPTED_IMAGE_TYPES, ATTACHMENT_LIMITS, attachmentsProblem } from '../lib/attachments';
import { EarlierHistory, type EarlierPage } from '../lib/earlier-history';
import { errorText } from '../lib/error-text';
import { prettyJson } from '../lib/format';
import { layoutStorage } from '../lib/layout-storage';
import { coerceWorkflowParams, missingWorkflowParams } from '../lib/workflow-params';


import ActionButton from './ActionButton';
import styles from './AgentSessionView.module.css';
import AgentSettingsSwitcher, { type AgentSettings } from './AgentSettingsSwitcher';
import ConnectionSwitcher, { type SwitchedConnection } from './ConnectionSwitcher';
import DirectoryPicker from './DirectoryPicker';
import ExecutionLog from './ExecutionLog';
import { FollowupBanner, FollowupControl, followupTargetOf } from './Followup';
import GoalControl from './GoalControl';
import Message, { MessageTextBlock, ThinkingBlock } from './Message';
import { OUTLINE_ROOT_KEY, ancestorKeys } from './outline';
import OutlineTree from './OutlineTree';
import { useApprovalSession, useAskedByApprovalDialog } from './PermissionApprovals';
import ProjectDashboardLink from './ProjectDashboardLink';
import ProjectFolderView, { readDeliverablesOnly, writeDeliverablesOnly } from './ProjectFolderView';
import RecentArtifacts from './RecentArtifacts';
import { ReflectControl, ReflectIcon, ReflectionBanner, reflectionTargetOf } from './Reflection';
import {
  SessionViewState,
  applySessionEvent,
  initialSessionViewState,
  seedSessionViewState,
} from './sessionEventReducer';
import SessionInfoButton from './SessionInfo';
import SessionLaunchNotice from './SessionLaunchNotice';
import TodoPanel from './TodoPanel';
import { TodoTitlesContext } from './todoTitles';
import { buildTree } from './transcript-tree-model';
import TranscriptTree from './TranscriptTree';
import WorkflowGraphView from './WorkflowGraphView';
import WorkflowOutputModal from './WorkflowOutputModal';

export interface AgentSessionViewProps {
  sessionId: string;
  session?: SessionSnapshot;
  onClosed?: (sessionId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenProject?: (projectId: string) => void;
  dashboardChat?: { restart: () => void; restarting: boolean };
}

// ---- reducer action types ----------------------------------------

type ViewAction =
  | { type: 'event'; event: SessionEvent }
  | { type: 'seed'; currentState?: string }
  | { type: 'setError'; error: string | null };

function reducer(state: SessionViewState, action: ViewAction): SessionViewState {
  switch (action.type) {
    case 'event':
      return applySessionEvent(state, action.event);
    case 'seed':
      return seedSessionViewState(state, { currentState: action.currentState });
    case 'setError':
      return { ...state, error: action.error };
    default:
      return state;
  }
}

/**
 * The SHARED session model, reduced alongside the desktop-local one.
 *
 * `@syndatis-agent/session-view` owns the transcript (entries, their order,
 * the group paths that nest a sub-workflow's or subagent's work) and the
 * session's state: its status, the question it asks, token usage, its goal,
 * a workflow's output. Every surface renders those from the same model, so
 * the desktop shows what the phone and VS Code show. The desktop reducer
 * beside it keeps only the inspector panes the shared model does not cover.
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
  | { type: 'rollback-echo'; id: string }
  /** The projection rebuilt with an earlier page of history taken in (`EarlierHistory`). */
  | { type: 'replace'; state: SharedViewState }
  /** Clears `request` only: the server may already have sent the next question. */
  | { type: 'clearHumanInput'; request: HumanInputRequest | undefined };

interface SharedActionResult {
  state: SharedViewState;
  optimisticId?: string;
}

/** Apply one action outside React's reducer contract; the projection mutates by design. */
function applySharedAction(state: SharedViewState, action: SharedAction): SharedActionResult {
  switch (action.type) {
    case 'event':
      return { state: applySharedEvent(state, action.event as SessionEventLike) };
    case 'seed':
      // The SSE effect subscribes independently of the effect that awaits the
      // snapshot, so on the path production takes (App.tsx mounts without a
      // snapshot) the replay can land first. What the stream already set wins;
      // the snapshot fills in only what the stream cannot say.
      return { state: mergeSnapshot(state, action.snapshot as SessionSnapshotLike) };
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
    case 'replace':
      return { state: action.state };
    case 'clearHumanInput':
      if (action.request && state.awaitingInput === action.request) state.awaitingInput = undefined;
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
function useSharedTranscript(): {
  shared: SharedViewState;
  dispatchShared: (action: SharedAction) => string | undefined;
  /** Bumped by every action: entries change in place, so this is what says the transcript moved. */
  version: number;
} {
  const stateRef = useRef<SharedViewState | null>(null);
  if (stateRef.current === null) stateRef.current = initialSharedState();
  const [version, renderVersion] = useReducer((n: number) => n + 1, 0);
  const dispatchShared = useCallback((action: SharedAction): string | undefined => {
    const result = applySharedAction(stateRef.current!, action);
    stateRef.current = result.state;
    renderVersion();
    return result.optimisticId;
  }, []);
  return { shared: stateRef.current, dispatchShared, version };
}

// ---- helpers -------------------------------------------------------

const formatToolArgs = (args: unknown): string => prettyJson(args);

/**
 * Context use, "12,345 / 120,000 tk (10%)" when the window is known and
 * "12,345 tk" otherwise, shaded from neutral to amber to red as it fills.
 */
const TokenBadge: React.FC<{ usage: TokenUsage }> = ({ usage }) => {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const total = usage.totalTokens ?? input + output;
  const max = usage.maxContextSize != null && usage.maxContextSize > 0 ? usage.maxContextSize : null;
  const pct = usage.usagePercent ?? (max ? Math.min(100, (total / max) * 100) : null);
  const label = max != null && pct != null
    ? `${total.toLocaleString()} / ${max.toLocaleString()} tk (${pct.toFixed(0)}%)`
    : `${total.toLocaleString()} tk`;
  const tone = pct == null || pct < 70
    ? styles.tokenBadgeNeutral
    : pct >= 90
      ? styles.tokenBadgeDanger
      : styles.tokenBadgeWarn;
  const updated = usage.updatedAt ? new Date(usage.updatedAt) : null;
  const title = [
    `Input ${input.toLocaleString()} · Output ${output.toLocaleString()}`,
    usage.model,
    updated && !Number.isNaN(updated.getTime()) ? `updated ${updated.toLocaleTimeString()}` : undefined,
  ].filter(Boolean).join(' · ');
  return (
    <span className={`${styles.tokenBadge} ${tone}`} title={title}>
      {label}
    </span>
  );
};

// ---- child: composer ----------------------------------------------

/**
 * The server's limits on what a message carries (10 files, 8 MB each, 20 MB
 * in all, an allow-list of image and audio types), checked here so the
 * composer says what is wrong instead of the send failing with a 400.
 */
const MAX_ATTACHMENTS = ATTACHMENT_LIMITS.files;
const ACCEPTED_TYPES = new Set([...ACCEPTED_IMAGE_TYPES, ...ACCEPTED_AUDIO_TYPES]);

/** Why one picked file cannot be sent, or null. */
function attachmentRefusal(file: File): string | null {
  const name = file.name || 'This file';
  if (!ACCEPTED_TYPES.has(file.type.toLowerCase())) {
    return `${name}: ${file.type || 'this type'} is not accepted. Send PNG, JPEG, GIF or WebP images, or WAV, MP3, WebM or Ogg audio.`;
  }
  if (file.size > ATTACHMENT_LIMITS.fileBytes) {
    return `${name} is larger than ${ATTACHMENT_LIMITS.fileBytes / 1024 / 1024} MB.`;
  }
  return null;
}

/** A steering wheel: the composer's switch between queueing a message and steering the running turn. */
const SteerIcon: React.FC<{ size?: number }> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
    <circle cx="12" cy="12" r="2" stroke="currentColor" strokeWidth="2" />
    <path d="M12 14v7M10 12H3M14 12h7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/**
 * The chat composer, deliberately SELF-CONTAINED: the draft text lives in
 * local state here, not in AgentSessionView. When it lived in the parent,
 * every keystroke re-rendered the entire session view — including every
 * Markdown+Prism render in the transcript — which made typing lag scale
 * with conversation size.
 */
const ChatComposer: React.FC<{
  sending: boolean;
  /**
   * A chat takes messages while it works: queued until it comes to rest, or
   * steered into the running turn. A workflow's composer locks instead.
   */
  steerable?: boolean;
  /** `delivery` is set when the session is busy: how the message is to reach it. */
  onSend: (text: string, attachments?: SessionAttachment[], delivery?: DeliveryMode) => void | Promise<void>;
  onInterrupt: () => void;
  /**
   * Pre-fill for the draft: a trailing user message the server stripped
   * on resume (its turn never ran). Applied once, and only while the
   * draft is still empty — never clobbers what the user is typing.
   */
  initialText?: string;
}> = React.memo(({ sending, steerable = false, onSend, onInterrupt, initialText }) => {
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<SessionAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [mode, setMode] = useState<DeliveryMode>('queue');
  // Files taken for this message, those still being read included: a second
  // drop before the first has been read must not pass the count.
  const taken = useRef(0);
  useEffect(() => {
    if (initialText) setText((cur) => (cur ? cur : initialText));
  }, [initialText]);
  // Busy, but taking messages. A steer is for the running turn only.
  const busy = sending && steerable;
  useEffect(() => {
    if (!busy) setMode('queue');
  }, [busy]);
  // A message with files waits for the turn to end whatever the switch says.
  const delivery: DeliveryMode = attachments.length > 0 ? 'queue' : mode;

  /**
   * Read picked / dropped / pasted files into base64 attachments. Images
   * and audio of the types the server takes, each within its size limit,
   * the `data:<mime>;base64,` prefix stripped (the wire contract wants raw
   * base64), at most MAX_ATTACHMENTS: what is refused is said, not dropped.
   */
  const addFiles = useCallback((files: File[]) => {
    const media = files.filter((f) => f.type.startsWith('image/') || f.type.startsWith('audio/'));
    if (media.length === 0) return;
    const refusals = media.map(attachmentRefusal).filter((reason): reason is string => reason !== null);
    const accepted = media.filter((f) => attachmentRefusal(f) === null);
    const room = MAX_ATTACHMENTS - taken.current;
    const reading = accepted.slice(0, Math.max(0, room));
    if (reading.length < accepted.length) refusals.push(`Up to ${MAX_ATTACHMENTS} files per message.`);
    setAttachError(refusals.length > 0 ? refusals.join(' ') : null);
    taken.current += reading.length;
    for (const file of reading) {
      const reader = new FileReader();
      reader.onload = () => {
        const url = typeof reader.result === 'string' ? reader.result : '';
        const base64 = url.slice(url.indexOf(',') + 1);
        setAttachments((prev) => [...prev, { data: base64, mimeType: file.type, name: file.name }]);
      };
      reader.onerror = () => {
        taken.current -= 1;
        setAttachError(`Could not read ${file.name}.`);
      };
      reader.readAsDataURL(file);
    }
  }, []);

  const removeAttachment = useCallback((index: number) => {
    taken.current -= 1;
    setAttachments((prev) => prev.filter((_, i) => i !== index));
    setAttachError(null);
  }, []);

  const send = async () => {
    const t = text.trim();
    if ((!t && attachments.length === 0) || (sending && !busy)) return;
    const problem = attachmentsProblem(attachments);
    if (problem) {
      setAttachError(problem);
      return;
    }
    const sentAs = busy ? delivery : undefined;
    setText('');
    try {
      await onSend(t, attachments.length > 0 ? attachments : undefined, sentAs);
      // Cleared only once the send succeeded — a failure keeps them so the
      // message can be retried without re-picking the files.
      taken.current = 0;
      setAttachments([]);
      setAttachError(null);
      // Steering is for one message; the next is queued again.
      if (sentAs === 'steer') setMode('queue');
    } catch {
      // handleSend already reported the error and rolled the echo back; the
      // text comes back for a retry unless the user started another.
      setText((cur) => cur || t);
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
        placeholder={
          !busy
            ? 'Type a message… (Ctrl/Cmd+Enter to send)'
            : delivery === 'steer'
              ? 'Steer the running turn… (Ctrl/Cmd+Enter)'
              : 'Queue a message for when this turn ends… (Ctrl/Cmd+Enter)'
        }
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
        disabled={sending && !busy}
        data-testid="chat-input"
      />
      <div className={styles.inputRow}>
        <span className={styles.hint}>
          {busy ? `Ctrl/Cmd+Enter to ${delivery === 'steer' ? 'steer' : 'queue'}` : 'Ctrl/Cmd+Enter to send'}
        </span>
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
          {busy && (
            <>
              <button
                type="button"
                className={`${styles.steerToggle} ${delivery === 'steer' ? styles.steerToggleOn : ''}`}
                onClick={() => setMode((m) => (m === 'steer' ? 'queue' : 'steer'))}
                aria-pressed={delivery === 'steer'}
                aria-label="Steer"
                disabled={attachments.length > 0}
                title={
                  attachments.length > 0
                    ? 'A message with files is queued: it cannot be steered into the running turn.'
                    : delivery === 'steer'
                      ? 'Steer: the message goes into the running turn, with the next tool result. Switches back to Queue after each steered message.'
                      : 'Queue: the message waits until the session comes to rest, then starts a turn of its own. Click to steer the running turn instead.'
                }
                data-testid="steer-toggle"
              >
                <SteerIcon />
              </button>
              <button
                type="button"
                className={styles.sendButton}
                onClick={() => void send()}
                disabled={text.trim() === '' && attachments.length === 0}
                data-testid="send-button"
              >
                {delivery === 'steer' ? 'Steer' : 'Queue'}
              </button>
            </>
          )}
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
 * What a busy chat holds and has not delivered yet, above the composer: each
 * message with how it goes, and a cross to take it back while that is still
 * possible (Claude Code keeps what it was given).
 */
const QueuedStrip: React.FC<{ queued: QueuedMessage[]; onCancel: (id: string) => void }> = ({ queued, onCancel }) => (
  <div className={styles.queuedStrip} data-testid="queued-strip" aria-label="Waiting to be delivered">
    {queued.map((q) => (
      <div key={q.id} className={styles.queuedItem} data-testid="queued-item">
        <span className={`${styles.queuedMode} ${q.mode === 'steer' ? styles.queuedModeSteer : ''}`}>
          {q.mode === 'steer' ? 'steer' : 'queued'}
        </span>
        {senderLabel(q.from, q.fromSessionId) && (
          <span className={styles.deliveryBadge} title={q.from === 'session' ? 'Another session wrote this; you did not' : undefined}>
            from {senderLabel(q.from, q.fromSessionId)}
          </span>
        )}
        <span className={styles.queuedText} title={q.content}>{q.content}</span>
        {q.attachments ? <span className={styles.queuedFiles}>+{q.attachments} file{q.attachments === 1 ? '' : 's'}</span> : null}
        {q.cancellable !== false ? (
          <button
            type="button"
            className={styles.chipRemove}
            onClick={() => onCancel(q.id)}
            title="Take this message back"
            aria-label={`Take back: ${q.content.slice(0, 60)}`}
          >
            ×
          </button>
        ) : (
          <span className={styles.queuedLocked} title="The agent already has this message: it can no longer be taken back.">sent</span>
        )}
      </div>
    ))}
  </div>
);

/**
 * How a delivered message reached a busy session, and who it came from: a
 * reflection chat, or another session (named by its id, which is what to
 * answer with).
 */
const DeliveryMarks: React.FC<{ delivery?: DeliveryMode; from?: 'reflection' | 'session'; fromSessionId?: string }> = ({ delivery, from, fromSessionId }) => {
  if (!delivery && !from) return null;
  const sender = senderLabel(from, fromSessionId);
  return (
    <div className={styles.deliveryMarks} data-testid="msg-delivery">
      {sender && <span className={styles.deliveryBadge}>from {sender}</span>}
      {delivery && (
        <span
          className={`${styles.deliveryBadge} ${delivery === 'steer' ? styles.deliveryBadgeSteer : ''}`}
          title={delivery === 'steer' ? 'Sent while the agent worked, into its running turn' : 'Sent while the agent worked, delivered when it came to rest'}
        >
          {delivery === 'steer' ? 'steered in' : 'sent from queue'}
        </span>
      )}
    </div>
  );
};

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
  const { run, loading, error, load } = useRunSteps(sessionId, entry);
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    load();
  };
  return (
    <div data-testid="msg-collapsed-run" className={styles.collapsedRun}>
      <button type="button" className={styles.collapsedRunToggle} onClick={toggle} aria-expanded={open}>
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

  if (entry.kind === 'notice' && entry.markdown) {
    return (
      <div data-testid={`msg-notice-${entry.level}`} className={styles.noteBody}>
        <MessageTextBlock text={entry.content} />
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
        <DeliveryMarks delivery={entry.delivery} from={entry.from} fromSessionId={entry.fromSessionId} />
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
        <Message text={{ content: entry.content }} type="user" />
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
          text={{ content: segmentsHaveText ? '' : entry.content, reasoningText: topReasoning }}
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
  const { whole, loading: loadingWhole, error: wholeError, canLoad, load: loadWhole } = useWholeToolPayload(sessionId, call);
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
            {call.truncated && canLoad && (
              <button type="button" className={styles.collapsedRunToggle} onClick={loadWhole} disabled={loadingWhole}>
                {loadingWhole ? 'Loading…' : `Show all ${call.truncated.length.toLocaleString()} characters`}
              </button>
            )}
            {wholeError && <div className={styles.subError} role="alert">Could not load the rest: {wholeError}</div>}
          </div>
        )}
      </div>
    </>
  );
};

const HumanInputForm: React.FC<{
  request: HumanInputRequest;
  onSubmit: (option: string | string[], params?: Record<string, unknown>) => void;
}> = ({ request, onSubmit }) => {
  const [selectedOption, setSelectedOption] = useState<HumanInputOption | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  // A question that takes several options: the names ticked so far.
  const [picked, setPicked] = useState<string[]>([]);
  const questionKey = `${request.executionId}\0${request.prompt}\0${request.options.map((o) => o.name).join('\0')}`;
  useEffect(() => { setPicked([]); }, [questionKey]);
  const togglePicked = (name: string) => setPicked((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]));

  const handleChoose = (opt: HumanInputOption) => {
    if (opt.requiredParams && opt.requiredParams.length > 0) {
      setSelectedOption(opt);
      setParamValues({});
    } else {
      onSubmit(opt.name);
    }
  };

  const [paramError, setParamError] = useState('');
  const submitWithParams = () => {
    if (!selectedOption) return;
    const declared = selectedOption.requiredParams ?? [];
    const missing = missingWorkflowParams(declared, paramValues);
    let parsed: Record<string, unknown>;
    try {
      if (missing.length > 0) throw new Error(`Fill in ${missing.map((p) => p.label ?? p.name).join(', ')}.`);
      parsed = coerceWorkflowParams(declared, paramValues);
    } catch (err) {
      setParamError(errorText(err));
      return;
    }
    setParamError('');
    onSubmit(selectedOption.name, parsed);
    setSelectedOption(null);
    setParamValues({});
  };

  return (
    <div className={styles.humanInputForm}>
      <div className={styles.humanInputPrompt}>{request.prompt}</div>
      {request.multiple ? (
        <>
          <div className={styles.humanInputOptions} role="group" aria-label="Choose any number of the options">
            {request.options.map((opt) => {
              const on = picked.includes(opt.name);
              return (
                <button
                  key={opt.name}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  className={`${styles.optionButton} ${on ? styles.optionButtonOn : ''}`}
                  onClick={() => togglePicked(opt.name)}
                >
                  <strong>{on ? '☑' : '☐'} {opt.label}</strong>
                  {opt.description && <span>{opt.description}</span>}
                </button>
              );
            })}
          </div>
          <div className={styles.paramInputActions}>
            <button
              type="button"
              className={styles.paramInputSubmit}
              disabled={picked.length === 0}
              onClick={() => onSubmit(request.options.filter((o) => picked.includes(o.name)).map((o) => o.name))}
            >
              Submit{picked.length > 0 ? ` (${picked.length})` : ''}
            </button>
          </div>
        </>
      ) : !selectedOption ? (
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
          {paramError && <div className={styles.attachError} role="alert">{paramError}</div>}
          <div className={styles.paramInputActions}>
            <button className={styles.paramInputSubmit} onClick={submitWithParams}>
              Submit
            </button>
            <button
              className={styles.paramInputCancel}
              onClick={() => { setSelectedOption(null); setParamError(''); }}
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

/**
 * A session opens at its last turns, at most this many events; "Load
 * earlier" reads the turns before, a page at a time. A long chat replayed
 * whole was tens of thousands of events.
 */
const REPLAY_WINDOW = { turns: 6, events: 2000 } as const;
const EARLIER_TURNS = 10;

const AgentSessionView: React.FC<AgentSessionViewProps> = ({
  sessionId,
  session: initialSession,
  onClosed,
  onOpenSession,
  onOpenProject,
  dashboardChat,
}) => {
  useApprovalSession(sessionId);
  const [session, setSession] = useState<SessionSnapshot | null>(initialSession ?? null);
  const [loading, setLoading] = useState(!initialSession);
  // The server replays the session's history into the SSE stream before live
  // events. Gate the transcript on it so a freshly-opened session shows a
  // loading screen (not a visible build-up) and then snaps to the newest
  // message, instead of rendering mid-replay and never reaching the bottom.
  const [replaying, setReplaying] = useState(true);
  const [state, dispatch] = useReducer(reducer, initialSessionViewState());
  // The transcript and the session's state are rendered from this one;
  // `state` drives the inspector panes. Both are fed the same events.
  const { shared, dispatchShared, version: sharedVersion } = useSharedTranscript();
  const askedByApprovalDialog = useAskedByApprovalDialog(sessionId, shared.awaitingInput);
  // The goal as the server answered a change from this view, until the stream reports it.
  const [goalSet, setGoalSet] = useState<ChatGoal | null | undefined>(undefined);
  useEffect(() => setGoalSet(undefined), [shared.goal]);
  const effectiveGoal = goalSet !== undefined
    ? goalSet
    : shared.goal !== undefined
      ? shared.goal
      : ((session?.metadata as { goal?: ChatGoal } | undefined)?.goal ?? null);
  // What the stream delivered and the earlier pages loaded, for a rebuild with the next page.
  const earlierHistory = useRef(new EarlierHistory());
  const [earlier, setEarlier] = useState<{ loading: boolean; error: string | null; generation: number }>({ loading: false, error: null, generation: 0 });
  const earlierLoading = useRef(false);
  /** Distance from the transcript's bottom when a page was asked for: the reader stays put. */
  const earlierAnchor = useRef<number | null>(null);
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
  // A chat that runs a coding agent (Claude Code, Codex, Antigravity, Mistral Agents): its model and effort, changed from the bar.
  const [changingAgentSettings, setChangingAgentSettings] = useState(false);
  const [agentSettings, setAgentSettings] = useState<AgentSettings | null>(null);
  const externalProvider = session?.metadata?.externalProvider;
  const agentProvider = typeof externalProvider === 'string' ? externalProvider : undefined;
  // The agent's own catalogue: it names the model in the bar and fills the pickers.
  const agentCatalog = useExecutorModels(agentProvider);
  useEffect(() => { setAgentSettings(null); setChangingAgentSettings(false); }, [sessionId]);
  const [showReasoning, setShowReasoning] = useShowReasoning();
  // The TODO list this session works in, and whether its panel is open or hidden.
  const [todoPanel, setTodoPanel] = useTodoPanel();
  const { state: todo, refreshSoon: refreshTodoSoon, select: selectTodoScope } = useTodoList(sessionId, !dashboardChat);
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
      storage: layoutStorage,
    });

  // Separate persisted layout for the chat + project-folder split.
  const { defaultLayout: chatFolderLayout, onLayoutChanged: onChatFolderLayoutChanged } =
    useDefaultLayout({
      id: 'syndatis.chatFolderView',
      storage: layoutStorage,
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
          dispatch({ type: 'seed', currentState: s.currentState });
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
          dispatch({ type: 'setError', error: errorText(err) });
          setLoading(false);
        });
    } else {
      dispatchShared({ type: 'seed', snapshot: initialSession });
      dispatch({ type: 'seed', currentState: initialSession.currentState });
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
    earlierHistory.current.reset();
    earlierLoading.current = false;
    setEarlier({ loading: false, error: null, generation: 0 });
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
        earlierHistory.current.hold(event as SessionEventLike);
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
        dispatch({ type: 'event', event });
        dispatchShared({ type: 'event', event });
      },
      (err) => {
        // EventSource auto-reconnects. Log but don't surface a toast —
        // onError fires on every reconnect attempt and would spam the UI.
        console.warn('[AgentSessionView] SSE error (will auto-reconnect):', err);
      },
      // Finished subagent runs come closed (opened on demand), long results
      // cut, and only the last turns: earlier ones load on request.
      { outline: true, window: REPLAY_WINDOW.turns, windowEvents: REPLAY_WINDOW.events },
    )
      .then((u) => {
        if (cancelled) u();
        else unsub = u;
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        dispatch({ type: 'setError', error: errorText(err) });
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

  // Auto-scroll transcript as the session changes — but ONLY while the user
  // is (near) the bottom. Reading older messages must not be yanked back down
  // by every streamed token. Keyed on the projection's version: a streamed
  // token grows an entry in place, which no entry count or reference shows.
  useEffect(() => {
    if (atBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [sharedVersion]);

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

  // The page before the window the session opened at, taken in by rebuilding
  // the projection; a live event that arrives meanwhile is held, so the
  // rebuild has it too.
  const loadEarlier = useCallback(async () => {
    const before = shared.earlierBefore;
    if (!before || earlierLoading.current) return;
    earlierLoading.current = true;
    setEarlier((e) => ({ ...e, loading: true, error: null }));
    try {
      const page = await getEarlierEvents(sessionId, before, EARLIER_TURNS);
      const el = scrollRef.current;
      earlierAnchor.current = el ? el.scrollHeight - el.scrollTop : null;
      dispatchShared({ type: 'replace', state: earlierHistory.current.rebuild(session as SessionSnapshotLike | null, page as EarlierPage) });
      // What came in is drawn, not held back behind the transcript's tail.
      setShowFullTranscript(true);
      setEarlier((e) => ({ loading: false, error: null, generation: e.generation + 1 }));
    } catch (err) {
      setEarlier((e) => ({ ...e, loading: false, error: errorText(err) }));
    } finally {
      earlierLoading.current = false;
    }
  }, [dispatchShared, session, sessionId, shared.earlierBefore]);

  // Earlier messages appear above what the reader was reading, which stays put.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || earlierAnchor.current === null) return;
    el.scrollTop = el.scrollHeight - earlierAnchor.current;
    earlierAnchor.current = null;
  }, [earlier.generation]);

  // --- actions ------------------------------------------------------

  // Draft text lives inside ChatComposer (local state) so keystrokes
  // don't re-render this whole component; we only receive the final text.
  // A chat takes a message while it works; an idle one ignores how and starts a turn.
  const takesWhileBusy = session?.type === 'chat';
  const handleSend = useCallback(
    async (text: string, attachments?: SessionAttachment[], delivery?: DeliveryMode): Promise<void> => {
      const files = attachments && attachments.length > 0 ? attachments : undefined;
      if (delivery) {
        // The session is busy: the message waits in the strip above the
        // composer (`message_queued`) and enters the transcript when it is
        // delivered, so there is no echo to show.
        try {
          await sendSessionMessage(sessionId, text, files, undefined, delivery);
        } catch (err) {
          dispatch({ type: 'setError', error: errorText(err) });
          throw err;
        }
        return;
      }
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
        // A chat that turned busy before this client heard of it queues the
        // message rather than refusing it.
        await sendSessionMessage(sessionId, text, files, undefined, takesWhileBusy ? 'queue' : undefined);
      } catch (err) {
        if (optimisticId) dispatchShared({ type: 'rollback-echo', id: optimisticId });
        dispatch({ type: 'setError', error: errorText(err) });
        // Rethrown so the composer keeps the draft attachments for a retry;
        // the error itself is already on screen from the dispatch above.
        throw err;
      }
    },
    [dispatchShared, sessionId, takesWhileBusy],
  );

  const handleCancelQueued = useCallback(async (queueId: string) => {
    try {
      // The strip loses it when `message_unqueued` arrives.
      await cancelQueuedMessage(sessionId, queueId);
    } catch (err) {
      dispatch({ type: 'setError', error: errorText(err) });
    }
  }, [sessionId]);

  const [compacting, setCompacting] = useState(false);
  const handleCompact = useCallback(async () => {
    setCompacting(true);
    try {
      await compactSession(sessionId);
      // Result narration (progress lines) and the refreshed badge arrive
      // over the SSE stream — nothing to apply locally.
    } catch (err) {
      dispatch({ type: 'setError', error: errorText(err) });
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
      setDirError(errorText(err));
    } finally {
      setSavingDir(false);
    }
  }, [dirDraft, sessionId]);

  const handleHumanInputSubmit = async (
    option: string | string[],
    params?: Record<string, unknown>,
  ) => {
    const answered = shared.awaitingInput;
    try {
      await provideSessionInput(sessionId, option, params);
      dispatchShared({ type: 'clearHumanInput', request: answered });
    } catch (err) {
      dispatch({ type: 'setError', error: errorText(err) });
    }
  };

  const handleInterrupt = async () => {
    try {
      await interruptSession(sessionId, 'User interrupt');
    } catch (err) {
      dispatch({ type: 'setError', error: errorText(err) });
    }
  };

  const handleResume = async () => {
    try {
      // The stream reports the run going again (`workflow_started`).
      await resumeSession(sessionId);
    } catch (err) {
      dispatch({ type: 'setError', error: errorText(err) });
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
      dispatch({ type: 'setError', error: errorText(err) });
    }
  };

  // --- render helpers ---------------------------------------------

  const typeBadgeClass = useMemo(() => {
    if (!session) return styles.badgeChat;
    if (session.type === 'workflow') return styles.badgeWorkflow;
    return styles.badgeChat;
  }, [session]);

  // The status as the shared model holds it: seeded from the snapshot, then
  // kept by the stream (the end of the replay says it, every turn changes it).
  const effectiveStatus = shared.status;
  // A turn is under way from the moment a message is sent, before the first token.
  const turnRunning = effectiveStatus === 'running' || shared.sending;
  const turnLive = turnRunning || effectiveStatus === 'waiting-input';
  // A workflow's final output: from the stream, or the snapshot of one that had finished.
  const workflowOutput = useMemo(() => parseWorkflowResult(shared.workflowOutput), [shared.workflowOutput]);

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
  const hasDirectory = !dashboardChat && session?.type === 'chat'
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
    return <div className={styles.loadingContainer} role={state.error ? 'alert' : undefined}>{state.error ?? 'Session not found.'}</div>;
  }

  // A reflection chat: the session it reflects on, linked at the top.
  const reflectionTarget = reflectionTargetOf(session.metadata);
  // A followup chat: the previous session it continues from, linked at the top.
  const followupTarget = followupTargetOf(session.metadata);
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
  const question = shared.awaitingInput;
  // An iterative workflow waiting for its next request says so in its status;
  // the question it asks is answered with the composer.
  const showInput = (session.type === 'chat' && !question)
    || (isIterative && (!!question || effectiveStatus === 'waiting-input'));
  const showHumanInputForm = !isIterative && !!question && !askedByApprovalDialog;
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
        {!dashboardChat && <ProjectDashboardLink session={session} onOpenProject={onOpenProject} />}
        {!dashboardChat && (reflectionTarget ? (
          <span className={`${styles.badge} ${styles.badgeReflection}`} data-testid="reflection-badge"><ReflectIcon size={11} /> Reflection</span>
        ) : (
          <span className={`${styles.badge} ${typeBadgeClass}`}>{isCodingProvider(agentProvider) ? agentName(agentProvider) : session.metadata?.coordinator ? 'Coordinator' : session.type}</span>
        ))}
        <span className={styles.title}>
          {dashboardChat ? 'Coordinator' : session.title ??
            (session.type === 'chat' ? 'Chat session' : session.id.slice(0, 8))}
        </span>
        <SessionInfoButton sessionId={session.id} refreshKey={effectiveStatus} className={styles.compactButton} />
        {(session.type !== 'chat' || !!session.metadata?.externalProvider) && (
          <span className={`${styles.statusBadge} ${statusBadgeClass}`}>{effectiveStatus}</span>
        )}
        {/* A top-level chat: native, or on Claude Code / Codex (the CLI's own /goal) or Mistral Agents (the server's). Antigravity has none. */}
        {!dashboardChat && session.type === 'chat' && !session.metadata?.parentSessionId && chatHasGoal(session.metadata) && (
          <GoalControl sessionId={session.id} goal={effectiveGoal} onChange={setGoalSet} agent={goalAgentOf(session.metadata)} />
        )}
        {/* Any session can be reflected on; a run cannot be nudged, but it can be read. */}
        {!dashboardChat && !reflectionTarget && (
          <ReflectControl sessionId={session.id} onOpenSession={onOpenSession} buttonClassName={styles.barButton} />
        )}
        {/* Any chat can spawn a followup chat on a chosen connection. */}
        {!dashboardChat && session.type === 'chat' && !reflectionTarget && (
          <FollowupControl
            sessionId={session.id}
            currentConnectionId={movedTo?.connectionId ?? (session.metadata as { connectionId?: string } | undefined)?.connectionId}
            running={turnLive}
            onOpenSession={onOpenSession}
            buttonClassName={styles.barButton}
          />
        )}
        {!dashboardChat && shared.usage && <TokenBadge usage={shared.usage} />}
        {!dashboardChat && session.type === 'chat' && !session.metadata?.externalProvider && (
          <button
            className={`${styles.compactButton} ${compacting ? styles.compactButtonBusy : ''}`}
            onClick={handleCompact}
            disabled={compacting || turnRunning}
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
        {/* The actions: they share the title's line while there is room and move to the next line together, to the right. */}
        <div className={styles.barActions}>
        {isWorkflow && workflowOutput && (
          <ActionButton
            plain
            icon={<Output fontSize="small" />}
            label="Output"
            className={styles.barButton}
            onClick={() => setOutputModalOpen(true)}
            tip="View the workflow's final output (declared outputParameters)"
          />
        )}
        {showWorkflowView && (
          <ActionButton
            plain
            icon={<ManageSearch fontSize="small" />}
            label={sidePanelOpen ? 'Hide Inspector' : 'Show Inspector'}
            on={sidePanelOpen}
            className={styles.barButton}
            onClick={() => setSidePanelOpen((o) => !o)}
            tip="Toggle the workflow inspector (state, memory, params) on the right"
          />
        )}
        {!dashboardChat && !showWorkflowView && hasDelegation && (
          <ActionButton
            plain
            icon={<AccountTree fontSize="small" />}
            label="Outline"
            on={outlineOpen}
            className={styles.barButton}
            onClick={() => setOutlineOpen((o) => !o)}
            tip="Show or hide the delegation tree"
          />
        )}
        {!dashboardChat && <ActionButton
          plain
          icon={<Checklist fontSize="small" />}
          label={todoPanel === 'hidden'
            ? `Show TODO${todo.snapshot?.counts.open ? ` (${todo.snapshot.counts.open})` : ''}`
            : 'Hide TODO'}
          detail={todoPanel === 'hidden' ? todo.snapshot?.counts.open || undefined : undefined}
          on={todoPanel !== 'hidden'}
          className={styles.barButton}
          onClick={() => setTodoPanel(todoPanel === 'hidden' ? 'open' : 'hidden')}
          aria-pressed={todoPanel !== 'hidden'}
          tip={todoPanel === 'hidden'
            ? 'Show the TODO panel: the plan this session works from'
            : 'Hide the TODO panel. It stays hidden until you show it again.'}
        />}
        {!dashboardChat && <ActionButton
          plain
          icon={<Psychology fontSize="small" />}
          label={showReasoning ? 'Hide Reasoning' : 'Show Reasoning'}
          on={showReasoning}
          className={styles.barButton}
          onClick={() => setShowReasoning(!showReasoning)}
          tip={showReasoning
            ? 'Hide model reasoning content (the thinking indicator stays visible)'
            : 'Show model reasoning content'}
        />}
        {!dashboardChat && projectDir && (
          <ActionButton
            plain
            icon={<Folder fontSize="small" />}
            label={folderViewOpen && !folderDeliverables ? 'Hide Files' : 'Show Files'}
            on={folderViewOpen && !folderDeliverables}
            className={styles.barButton}
            onClick={() => toggleFolder(false)}
            tip="Toggle the project folder browser beside the chat"
          />
        )}
        {!dashboardChat && projectDir && (
          <ActionButton
            plain
            icon={<Inventory2 fontSize="small" />}
            label={folderViewOpen && folderDeliverables
              ? 'Hide Deliverables'
              : `Deliverables${deliverableCount ? ` (${deliverableCount})` : ''}`}
            detail={deliverableCount || undefined}
            on={folderViewOpen && folderDeliverables}
            className={styles.barButton}
            onClick={() => toggleFolder(true)}
            aria-expanded={folderViewOpen && folderDeliverables}
            aria-controls={`${folderTabsId}-panel`}
            tip="Files the agents published for you (reports, pages, PDFs): preview them here, or copy a link that opens without signing in"
          />
        )}
        {session.type === 'chat' && !session.metadata?.externalProvider && (() => {
          const connectionId = movedTo?.connectionId ?? (session.metadata as { connectionId?: string } | undefined)?.connectionId;
          const model = movedTo ? movedTo.model : session.metadata?.model;
          return (
            <ActionButton
              plain
              icon={<SwapHoriz fontSize="small" />}
              label={switchingConnection ? 'Cancel Connection' : 'Change Connection'}
              on={switchingConnection}
              className={styles.barButton}
              onClick={() => setSwitchingConnection((v) => !v)}
              disabled={dashboardChat?.restarting}
              tip={`Runs on ${connectionId ?? 'its connection'}${model ? ` · ${model}` : ''}. Move it to another connection, also while it runs.`}
            />
          );
        })()}
        {agentProvider && (() => {
          const meta = (session.metadata ?? {}) as { model?: string; effort?: string };
          const label = runsOnLabel(agentProvider, agentSettings ? agentSettings.model : meta.model, agentSettings ? agentSettings.effort : meta.effort, agentCatalog);
          return (
            <ActionButton
              plain
              icon={<Memory fontSize="small" />}
              label={changingAgentSettings ? 'Cancel Model' : label}
              on={changingAgentSettings}
              className={styles.barButton}
              onClick={() => setChangingAgentSettings((v) => !v)}
              aria-expanded={changingAgentSettings}
              tip={`Runs on ${label}. Change the model or the effort; the change applies from the next turn.`}
            />
          );
        })()}
        {!dashboardChat && session.type === 'chat' && !session.metadata?.externalProvider && (
          <ActionButton
            plain
            icon={<DriveFileMove fontSize="small" />}
            label={editingDir ? 'Cancel Dir' : 'Change Dir'}
            on={editingDir}
            className={styles.barButton}
            onClick={() => { setDirDraft(projectDir ?? ''); setDirError(null); setEditingDir((v) => !v); }}
            tip={projectDir ? `Working directory: ${projectDir}` : 'Set the working directory for this chat'}
          />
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
              <ActionButton
                plain
                icon={<PlayArrow fontSize="small" />}
                label="Resume"
                className={styles.barButton}
                onClick={handleResume}
                disabled={!resumable}
                tip={
                  resumable
                    ? 'Resume the workflow from where it was last running'
                    : 'Completed workflows cannot be resumed'
                }
              />
            );
          }
          // Chat sessions interrupt via the send/stop button next to the
          // composer (see the input area), so no top-bar Interrupt here.
          if (session?.type === 'chat' && (!session.metadata?.externalProvider || !isLive)) return null;
          return (
            <ActionButton plain icon={<Stop fontSize="small" />} label="Interrupt" className={styles.barButton} onClick={handleInterrupt} tip="Interrupt" />
          );
        })()}
        {dashboardChat ? (
          <ActionButton plain icon={<RestartAlt fontSize="small" />} label={dashboardChat.restarting ? 'Restarting…' : 'Restart chat'} className={styles.barButton} onClick={dashboardChat.restart} disabled={dashboardChat.restarting || switchingConnection} />
        ) : <ActionButton
          plain
          icon={<Delete fontSize="small" />}
          label="Delete"
          className={`${styles.barButton} ${styles.barButtonDanger}`}
          onClick={handleDelete}
          tip="Delete this session"
        />}
        </div>
      </div>
      {reflectionTarget && <ReflectionBanner target={reflectionTarget} onOpenSession={onOpenSession} />}
      {followupTarget && <FollowupBanner target={followupTarget} onOpenSession={onOpenSession} />}
      {switchingConnection && session.type === 'chat' && !session.metadata?.externalProvider && (
        <ConnectionSwitcher
          sessionId={session.id}
          connectionId={movedTo?.connectionId ?? (session.metadata as { connectionId?: string } | undefined)?.connectionId}
          running={turnLive}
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
          running={turnLive}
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
              disabled={savingDir || !dirDraft.trim() || turnRunning}
              title={turnRunning ? 'Wait for the current turn to finish' : 'Save the working directory'}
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
                {showHumanInputForm && question && (
                  <div className={styles.workflowInputArea}>
                    <HumanInputForm request={question} onSubmit={handleHumanInputSubmit} />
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
                        {/* The header's badge again, where the run is being watched. */}
                        {shared.usage && (
                          <div className={styles.workflowInspectorTokenRow}>
                            <span className={styles.workflowInspectorTokenLabel}>Context</span>
                            <TokenBadge usage={shared.usage} />
                          </div>
                        )}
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
        {!dashboardChat && <TodoPanel state={todo} preference={todoPanel} onPreferenceChange={setTodoPanel} onSelectScope={selectTodoScope} />}
      </div>
      {/* Completion banner — shows once the workflow's terminal state
          has produced an output. Renders below the body, above
          whatever input area would otherwise sit there. Persists for
          the lifetime of the session view; the user dismisses it by
          clicking the banner button (or by viewing the output, which
          auto-dismisses). */}
      {isWorkflow && workflowOutput && !outputModalOpen && (
        <div className={styles.completionBanner}>
          <span className={styles.completionBannerIcon}>✓</span>
          <span className={styles.completionBannerText}>
            {workflowOutput.successMessage ?? 'Workflow complete — output ready.'}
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
      {outputModalOpen && workflowOutput && (
        <WorkflowOutputModal
          output={workflowOutput.output}
          successMessage={workflowOutput.successMessage}
          raw={workflowOutput.raw}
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
            {!dashboardChat && outlineOpen && hasDelegation && (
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
              {/* The session opened at its last turns; what came before is read on request. */}
              {hiddenCount === 0 && shared.earlierBefore !== undefined && (
                <div className={styles.earlier} data-testid="load-earlier">
                  {earlier.loading ? (
                    <span role="status">Loading earlier messages…</span>
                  ) : earlier.error ? (
                    <>
                      <span role="alert">Could not load earlier messages: {earlier.error}</span>
                      <button type="button" className={styles.loadEarlier} onClick={() => void loadEarlier()}>Retry</button>
                    </>
                  ) : (
                    <button type="button" className={styles.loadEarlier} onClick={() => void loadEarlier()}>
                      Earlier messages not loaded — Load earlier
                    </button>
                  )}
                </div>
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

          {showHumanInputForm && question && (
            <HumanInputForm request={question} onSubmit={handleHumanInputSubmit} />
          )}

          {takesWhileBusy && shared.queued.length > 0 && (
            <QueuedStrip queued={shared.queued} onCancel={(id) => void handleCancelQueued(id)} />
          )}

          {showInput && (
            <ChatComposer
              // A Claude Code turn announces each message it writes; the run's
              // status says whether it is still going.
              sending={shared.sending || (takesWhileBusy && shared.status === 'running')}
              steerable={takesWhileBusy}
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
