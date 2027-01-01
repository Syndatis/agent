/**
 * One session on a phone: Chat / Steps / TODO / Info tabs above a composer
 * with a microphone and attachments (a photo from the camera, images or
 * audio from the phone). Everything a run can ask of the user — a question
 * with options, an interrupt, a resume — is reachable with a thumb, and so is
 * what the desktop's session bar offers: goal, connection, model, working
 * directory, title, files, deliverables, artifacts, compaction, deletion. A
 * workflow run's graph and output open as screens of their own.
 */
import { chatHasGoal, goalAgentOf, goalStateLabel, isCodingProvider, parseWorkflowResult, senderLabel, todoTitlesByList, visitedStates, type ChatGoal, type DeliveryMode, type HumanInputOption, type HumanInputRequest, type QueuedMessage, type SessionAttachment } from '@syndatis-agent/session-view';
import { todoCallFinished } from '@syndatis-agent/session-view';
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import ConnectionSwitcher, { type SwitchedConnection } from '../components/ConnectionSwitcher';
import { FollowupBanner, FollowupControl, followupTargetOf } from '../components/Followup';
import GoalControl from '../components/GoalControl';
import { useApprovalSession, useAskedByApprovalDialog, usePermissionApprovals } from '../components/PermissionApprovals';
import ProjectDashboardLink from '../components/ProjectDashboardLink';
import RecentArtifacts from '../components/RecentArtifacts';
import { ReflectControl, ReflectionBanner, ReflectionMark, reflectionTargetOf } from '../components/Reflection';
import { connectionLabel, turnsLabel, useSessionInfo } from '../components/SessionInfo';
import TodoPanel from '../components/TodoPanel';
import { TodoTitlesContext } from '../components/todoTitles';
import { WorkflowOutputActions, WorkflowOutputBody } from '../components/WorkflowOutputModal';
import { useTodoList } from '../hooks/useTodoList';
import { listProjects, type ProjectWithTasks } from '../lib/api';
import { ATTACHMENT_LIMITS, attachmentsProblem, readAttachment } from '../lib/attachments';
import { errorText } from '../lib/error-text';
import { jobTime } from '../lib/job-format';
import { appendDictation, type SpeechBackend } from '../lib/speech';
import { coerceWorkflowParams } from '../lib/workflow-params';
import { scopeLabel } from '../lib/workspace-scope';

import { AttachIcon, BackIcon } from './icons';
import { MicButton } from './MicButton';
import styles from './mobile.module.css';
import { risksOver } from './MobileApprovals';
import { ChatList, StepsTree, delegationCount, type TranscriptOptions } from './MobileTranscript';
import { AgentModelEditor, DeleteSessionButton, DirectoryEditor, TitleEditor } from './SessionActions';
import { SessionDeliverables } from './SessionDeliverables';
import { useBackClose } from './useBackClose';
import { useSessionStream } from './useSessionStream';

const ProjectFolderView = lazy(() => import('../components/ProjectFolderView'));
const WorkflowGraphView = lazy(() => import('../components/WorkflowGraphView'));

/** What opens over the session, closed by its back button and by Android's. */
type Overlay = 'files' | 'graph' | 'output';

export type SessionTab = 'chat' | 'steps' | 'todo' | 'info';

export interface MobileSessionViewProps {
  sessionId: string;
  speech: SpeechBackend | null;
  speechLanguage?: string;
  showReasoning: boolean;
  onToggleReasoning: () => void;
  /** Absent where the session is a tab of its own (the dashboard's chat), not a screen pushed over one. */
  onBack?: () => void;
  onOpenProject?: (projectId: string) => void;
  /** A title for the header in place of the session's own. */
  titleOverride?: string;
  /** The session was deleted from its Info tab. Without it, the tab offers no Delete. */
  onDeleted?: () => void;
  /** Open another session (a reflection, or the session a reflection is on); without it, a `?session=` link does. */
  onOpenSession?: (id: string) => void;
  dashboardChat?: { restart: () => void; restarting: boolean; error: string };
}

export const MobileSessionView: React.FC<MobileSessionViewProps> = ({
  sessionId,
  speech,
  speechLanguage,
  showReasoning,
  onToggleReasoning,
  onBack,
  onOpenProject,
  titleOverride,
  onDeleted,
  onOpenSession,
  dashboardChat,
}) => {
  useApprovalSession(sessionId);
  // The TODO list this session works in; a finished TODO call is the earliest sign it moved.
  const todo = useTodoList(sessionId, !dashboardChat);
  const pendingTodoCalls = useRef(new Set<string>());
  const refreshTodoSoon = todo.refreshSoon;
  // Tool rows name TODO elements by title, from the lists loaded here.
  const todoTitleOf = useMemo(
    () => todoTitlesByList([todo.state.snapshot, todo.state.wider], todo.state.snapshot?.list),
    [todo.state.snapshot, todo.state.wider],
  );
  const onEvent = useCallback((event: { type?: string; data?: unknown }) => {
    if (todoCallFinished(pendingTodoCalls.current, event)) refreshTodoSoon();
  }, [refreshTodoSoon]);
  const stream = useSessionStream(sessionId, { onEvent });
  const { state } = stream;
  const askedByApprovalDialog = useAskedByApprovalDialog(sessionId, state.awaitingInput);
  // What the Info tab changed, until a reload of the session brings it.
  const [renamed, setRenamed] = useState<string>();
  const [movedDir, setMovedDir] = useState<string>();
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const closeOverlay = useBackClose(overlay !== null, () => setOverlay(null));
  const [showRawOutput, setShowRawOutput] = useState(false);
  const [tab, setTab] = useState<SessionTab>('chat');
  const [switchingConnection, setSwitchingConnection] = useState(false);
  const [movedTo, setMovedTo] = useState<SwitchedConnection | null>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const options = useMemo<TranscriptOptions>(() => ({ showReasoning, sessionId, onOpenSession }), [showReasoning, sessionId, onOpenSession]);

  useEffect(() => {
    setTab('chat');
    setOpen(new Set());
    setRenamed(undefined);
    setMovedDir(undefined);
    setOverlay(null);
    setShowRawOutput(false);
    setSwitchingConnection(false);
    setMovedTo(null);
    pendingTodoCalls.current = new Set();
  }, [sessionId]);

  const toggle = useCallback((key: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openDelegation = useCallback((key: string) => {
    setOpen((prev) => new Set(prev).add(key));
    setTab('steps');
  }, []);

  // Follow the conversation while the user is at the bottom; never yank
  // them back down while they read older messages.
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current && tab === 'chat') el.scrollTop = el.scrollHeight;
  });

  const running = state.status === 'running';
  // A chat takes messages while it works: queued, or steered into the running turn.
  const takesWhileBusy = stream.snapshot?.type === 'chat';
  const meta = (stream.snapshot?.metadata ?? {}) as Record<string, unknown>;
  // An iterative workflow is a chat: the question it asks between iterations
  // is answered from the composer, a request at a time.
  const iterative = state.iterative || meta.iterative === true;
  const asks = !!state.awaitingInput && !askedByApprovalDialog && !iterative;
  const workflowConfig = meta.workflowConfig as { name?: unknown; initialState?: unknown } | undefined;
  const workflowName = workflowConfig?.name;
  const isWorkflow = stream.snapshot?.type === 'workflow';
  const workflowOutput = useMemo(() => (isWorkflow ? parseWorkflowResult(state.workflowOutput) : null), [isWorkflow, state.workflowOutput]);
  // The projection changes in place, so the set is remade only when a state is new: the graph redraws on a new one.
  const visitedNames = [...visitedStates(state), ...(state.currentState && typeof workflowConfig?.initialState === 'string' ? [workflowConfig.initialState] : [])].sort().join('\n');
  const visited = useMemo(() => new Set(visitedNames.split('\n').filter(Boolean)), [visitedNames]);
  const title = titleOverride || renamed || stream.snapshot?.title?.trim()
    || (stream.snapshot?.type === 'workflow' ? (typeof workflowName === 'string' && workflowName.trim()) || 'Workflow' : 'Chat');
  // A reflection chat: the session it reflects on, linked at the top of the chat.
  const reflectionTarget = reflectionTargetOf(meta);
  const followupTarget = followupTargetOf(meta);
  const directory = movedDir ?? (typeof meta.projectDirectory === 'string' && meta.projectDirectory ? meta.projectDirectory : undefined);
  const todoOpen = todo.state.snapshot?.counts.open ?? 0;
  const switchable = stream.snapshot?.type === 'chat' && !meta.externalProvider;
  const connectionId = movedTo?.connectionId ?? (typeof meta.connectionId === 'string' ? meta.connectionId : undefined);

  if (overlay === 'files' && directory) {
    return (
      <OverlayScreen testId="m-files" title="Files" note={directory} onBack={closeOverlay}>
        <div className={styles.filesBody}>
          <ProjectFolderView root={directory} sessionId={sessionId} />
        </div>
      </OverlayScreen>
    );
  }
  if (overlay === 'graph' && workflowConfig) {
    return (
      <OverlayScreen
        testId="m-graph"
        title="Workflow graph"
        note={`${state.currentState ? `at ${state.currentState}` : state.status}${state.earlierBefore ? ' · states before the loaded steps are not marked' : ''}`}
        onBack={closeOverlay}
      >
        <div className={styles.graphBody}>
          <WorkflowGraphView config={workflowConfig} currentState={state.currentState ?? null} visitedStates={visited} />
        </div>
      </OverlayScreen>
    );
  }
  if (overlay === 'output' && workflowOutput) {
    return (
      <OverlayScreen testId="m-output" title="Output" note={title} onBack={closeOverlay}>
        <div className={styles.outputBody}>
          <div className={styles.outputActions}>
            <WorkflowOutputActions output={workflowOutput} showRaw={showRawOutput} onShowRaw={setShowRawOutput} />
          </div>
          <WorkflowOutputBody {...workflowOutput} showRaw={showRawOutput} />
        </div>
      </OverlayScreen>
    );
  }

  const goal = state.goal !== undefined ? state.goal : ((stream.snapshot?.metadata as { goal?: ViewGoal } | undefined)?.goal ?? null);
  const steps = delegationCount(state);

  return (
    <div className={styles.screen} data-testid="mobile-session">
      <header className={styles.topBar}>
        {(onBack || (dashboardChat && tab === 'steps')) && (
          <button type="button" className={styles.iconButton} onClick={onBack ?? (() => setTab('chat'))} aria-label="Back">
            <BackIcon />
          </button>
        )}
        <div className={styles.topTitle}>
          {title}
          <span className={styles.topSub}>
            {reflectionTarget && <><ReflectionMark target={reflectionTarget} />{' '}</>}
            {state.status}
            {state.currentState ? ` · ${state.currentState}` : ''}
            {state.usage?.totalTokens != null ? ` · ${fmtTokens(state.usage.totalTokens)} tok` : ''}
            {!dashboardChat && goal ? ` · goal ${goalStateLabel(goal)}` : ''}
          </span>
          {stream.snapshot && onOpenProject && <ProjectDashboardLink session={stream.snapshot} onOpenProject={onOpenProject} />}
        </div>
        {dashboardChat && tab === 'chat' && switchable && (
          <button type="button" className={styles.secondary} onClick={() => setSwitchingConnection((v) => !v)} aria-expanded={switchingConnection} disabled={dashboardChat.restarting}>
            Change connection
          </button>
        )}
        {dashboardChat && tab === 'chat' && (
          <button type="button" className={styles.secondary} onClick={dashboardChat.restart} disabled={dashboardChat.restarting || switchingConnection}>
            {dashboardChat.restarting ? 'Restarting…' : 'Restart chat'}
          </button>
        )}
        {running && (!dashboardChat || tab === 'steps') && (
          <button type="button" className={styles.iconButton} onClick={() => void stream.interrupt()} aria-label="Stop the run">
            ■
          </button>
        )}
      </header>

      {!dashboardChat && (
        <div className={styles.tabs} role="tablist">
          <TabButton id="chat" current={tab} onSelect={setTab} label="Chat" />
          <TabButton id="steps" current={tab} onSelect={setTab} label="Steps" count={steps} />
          <TabButton id="todo" current={tab} onSelect={setTab} label="TODO" count={todoOpen} />
          <TabButton id="info" current={tab} onSelect={setTab} label="Info" />
        </div>
      )}
      {dashboardChat && tab === 'chat' && switchingConnection && switchable && (
        <ConnectionSwitcher
          sessionId={sessionId}
          connectionId={connectionId}
          running={running || state.status === 'waiting-input'}
          onSwitched={(to) => { setMovedTo(to); setSwitchingConnection(false); }}
          onCancel={() => setSwitchingConnection(false)}
        />
      )}
      {dashboardChat?.error && <div className={styles.banner} role="alert">{dashboardChat.error}</div>}

      {stream.error && (
        <div className={styles.banner} role="alert">
          <span>{stream.error}</span>
          <button type="button" className={styles.secondary} onClick={stream.clearError}>
            ✕
          </button>
        </div>
      )}

      {tab === 'chat' && reflectionTarget && <ReflectionBanner target={reflectionTarget} onOpenSession={onOpenSession} />}
      {tab === 'chat' && followupTarget && <FollowupBanner target={followupTarget} onOpenSession={onOpenSession} />}
      {tab === 'chat' && (
        <div className={styles.relative} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <div className={styles.scroll} ref={scrollRef} onScroll={onScroll} role={dashboardChat ? undefined : 'tabpanel'} style={{ flex: 1 }}>
            {stream.loading ? (
              <div className={styles.empty}>Loading…</div>
            ) : (
              <TodoTitlesContext.Provider value={todoTitleOf}>
                <ChatList
                  key={sessionId}
                  state={state}
                  options={options}
                  onOpenDelegation={openDelegation}
                  // Not while the window replays: the half-drawn chat leaves the top
                  // in view, which loaded the page before the window on every open.
                  earlier={{ available: state.earlierBefore !== undefined && !stream.replaying, ...stream.earlier, load: () => void stream.loadEarlier() }}
                />
              </TodoTitlesContext.Provider>
            )}
          </div>
          {stream.replaying && !stream.loading && (
            <div className={styles.replaying} role="status" data-testid="mobile-replaying">
              <span className={styles.spinner} aria-hidden="true" />
              <span>Replaying conversation history, please wait…</span>
            </div>
          )}
        </div>
      )}
      {tab === 'steps' && (
        <div className={styles.scroll} role={dashboardChat ? undefined : 'tabpanel'}>
          <TodoTitlesContext.Provider value={todoTitleOf}>
            <StepsTree state={state} options={options} open={open} onToggle={toggle} />
          </TodoTitlesContext.Provider>
        </div>
      )}
      {tab === 'todo' && (
        <div className={styles.todoTab} role="tabpanel" data-testid="m-todo">
          <TodoPanel state={todo.state} onSelectScope={todo.select} variant="sheet" />
        </div>
      )}
      {tab === 'info' && (
        <div className={styles.scroll} role="tabpanel">
          <InfoPanel
            stream={stream}
            showReasoning={showReasoning}
            onToggleReasoning={onToggleReasoning}
            title={title}
            onRenamed={setRenamed}
            directory={directory}
            onDirectoryChanged={setMovedDir}
            onBrowseFiles={() => setOverlay('files')}
            onShowGraph={workflowConfig ? () => setOverlay('graph') : undefined}
            onShowOutput={workflowOutput ? () => setOverlay('output') : undefined}
            onDeleted={onDeleted}
            onOpenSession={onOpenSession}
          />
        </div>
      )}

      {tab === 'chat' && workflowOutput && (
        <div className={styles.outputReady} role="status">
          <span>{workflowOutput.successMessage ?? 'The workflow finished; its output is ready.'}</span>
          <button type="button" className={styles.secondary} onClick={() => setOverlay('output')}>View output</button>
        </div>
      )}

      {asks && state.awaitingInput && (state.awaitingInput.kind === 'tool-permission'
        ? <ApprovalQuestion request={state.awaitingInput} onAnswer={stream.answer} />
        : <Question request={state.awaitingInput} onAnswer={stream.answer} />)}

      {tab === 'chat' && takesWhileBusy && state.queued.length > 0 && (
        <QueuedStrip queued={state.queued} onCancel={stream.cancelQueued} />
      )}
      {tab === 'chat' && (!state.awaitingInput || iterative) && (
        <Composer
          disabled={stream.loading || stream.replaying}
          running={running}
          steerable={takesWhileBusy}
          // A workflow takes text only: its messages become a question's answer.
          attachable={stream.snapshot?.type !== 'workflow'}
          speech={speech}
          speechLanguage={speechLanguage}
          onSend={stream.send}
          onStop={stream.interrupt}
        />
      )}
    </div>
  );
};

/** A screen over the session: its header with a back button, and what it shows once that has loaded. */
const OverlayScreen: React.FC<{ testId: string; title: string; note: string; onBack: () => void; children: React.ReactNode }> = ({ testId, title, note, onBack, children }) => (
  <div className={styles.screen} data-testid={testId}>
    <header className={styles.topBar}>
      <button type="button" className={styles.iconButton} onClick={onBack} aria-label="Back">
        <BackIcon />
      </button>
      <div className={styles.topTitle}>
        {title}
        <span className={styles.topSub}>{note}</span>
      </div>
    </header>
    <Suspense fallback={<div className={styles.empty}>Loading…</div>}>{children}</Suspense>
  </div>
);

const TabButton: React.FC<{
  id: SessionTab;
  current: SessionTab;
  onSelect: (t: SessionTab) => void;
  label: string;
  count?: number;
}> = ({ id, current, onSelect, label, count }) => (
  <button type="button" role="tab" className={styles.tab} aria-selected={current === id} onClick={() => onSelect(id)}>
    {label}
    {count ? <span className={styles.tabCount}>{count}</span> : null}
  </button>
);

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

// ---- composer ------------------------------------------------------

/** A steering wheel: the switch between queueing a message and steering the running turn. */
const SteerIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
    <circle cx="12" cy="12" r="2" stroke="currentColor" strokeWidth="2" />
    <path d="M12 14v7M10 12H3M14 12h7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

const Composer: React.FC<{
  disabled: boolean;
  running: boolean;
  /** A chat takes messages while it works; a workflow's composer waits instead. */
  steerable?: boolean;
  /** Whether messages can carry files (a workflow's cannot). */
  attachable?: boolean;
  speech: SpeechBackend | null;
  speechLanguage?: string;
  onSend: (text: string, attachments?: SessionAttachment[], delivery?: DeliveryMode) => Promise<boolean>;
  onStop: () => Promise<void>;
}> = ({ disabled, running, steerable = false, attachable = true, speech, speechLanguage, onSend, onStop }) => {
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<DeliveryMode>('queue');
  const [interim, setInterim] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<SessionAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const [attachMenu, setAttachMenu] = useState(false);
  const shown = interim ? appendDictation(draft, interim) : draft;
  const canSend = !!draft.trim() || attachments.length > 0;
  // Busy, but taking messages. A steer is for the running turn only, and a
  // message with files waits for the turn to end whatever the switch says.
  const busy = running && steerable;
  useEffect(() => {
    if (!busy) setMode('queue');
  }, [busy]);
  const delivery: DeliveryMode = attachments.length > 0 ? 'queue' : mode;

  const addFiles = useCallback(async (files: File[]) => {
    setAttachMenu(false);
    if (files.length === 0) return;
    const room = ATTACHMENT_LIMITS.files - attachments.length;
    const taken = files.slice(0, Math.max(0, room));
    const problems: string[] = taken.length < files.length ? [`Up to ${ATTACHMENT_LIMITS.files} files per message.`] : [];
    setReading((n) => n + taken.length);
    const read = await Promise.all(taken.map(async (file) => {
      try {
        return await readAttachment(file);
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setReading((n) => n - 1);
      }
    }));
    const added = read.filter((a): a is SessionAttachment => a !== null);
    setAttachments((prev) => {
      const next = [...prev, ...added];
      const whole = attachmentsProblem(next);
      setAttachError([...problems, ...(whole ? [whole] : [])].join(' ') || null);
      return next;
    });
  }, [attachments.length]);

  const remove = useCallback((index: number) => {
    setAttachments((prev) => {
      const next = prev.filter((_, i) => i !== index);
      setAttachError(attachmentsProblem(next));
      return next;
    });
  }, []);

  const submit = useCallback(async () => {
    const text = draft.trim();
    if ((!text && attachments.length === 0) || (running && !busy) || reading > 0) return;
    const whole = attachmentsProblem(attachments);
    if (whole) {
      setAttachError(whole);
      return;
    }
    const sent = attachments;
    const sentAs = busy ? delivery : undefined;
    setDraft('');
    setAttachments([]);
    setAttachError(null);
    // A failed send gives the files back for a retry; the text is in the banner's message.
    if (!(await onSend(text, sent.length > 0 ? sent : undefined, sentAs))) {
      setAttachments(sent);
      setDraft((d) => d || text);
    } else if (sentAs === 'steer') {
      // Steering is for one message; the next is queued again.
      setMode('queue');
    }
  }, [attachments, busy, delivery, draft, onSend, reading, running]);

  const onResult = useCallback((text: string) => {
    setInterim('');
    setDraft((d) => appendDictation(d, text));
  }, []);

  const picked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    void addFiles(files);
  };

  return (
    <>
      {micError && (
        <div className={styles.hint} role="status">
          {micError}
        </div>
      )}
      {attachError && (
        <div className={styles.hint} role="alert" data-testid="m-attach-error">
          {attachError}
        </div>
      )}
      {(attachments.length > 0 || reading > 0) && (
        <div className={styles.chips} data-testid="m-attachments">
          {attachments.map((a, i) => (
            <span key={`${a.name ?? a.mimeType}-${i}`} className={styles.chip}>
              {a.mimeType.startsWith('image/') ? (
                <img className={styles.chipThumb} src={`data:${a.mimeType};base64,${a.data}`} alt="" />
              ) : (
                <span aria-hidden="true">♪</span>
              )}
              <span className={styles.chipName}>{a.name ?? a.mimeType}</span>
              <button type="button" className={styles.chipRemove} onClick={() => remove(i)} aria-label={`Remove ${a.name ?? 'attachment'}`}>
                ×
              </button>
            </span>
          ))}
          {reading > 0 && <span className={styles.chip}>Reading {reading}…</span>}
        </div>
      )}
      {attachMenu && (
        <div className={styles.attachMenu} data-testid="m-attach-menu">
          <label className={styles.secondary}>
            Take a photo
            <input type="file" accept="image/*" capture="environment" className={styles.hiddenInput} onChange={picked} />
          </label>
          <label className={styles.secondary}>
            Images or audio
            <input type="file" accept="image/*,audio/*" multiple className={styles.hiddenInput} onChange={picked} data-testid="m-attach-input" />
          </label>
        </div>
      )}
      <div className={styles.composer}>
        {attachable && (
          <button
            type="button"
            className={styles.mic}
            onClick={() => setAttachMenu((v) => !v)}
            aria-expanded={attachMenu}
            aria-label="Attach a photo, images or audio"
            disabled={disabled}
            data-testid="m-attach"
          >
            <AttachIcon />
          </button>
        )}
        <textarea
          className={styles.textarea}
          data-interim={interim ? 'true' : undefined}
          value={shown}
          onChange={(e) => {
            setInterim('');
            setDraft(e.target.value);
          }}
          placeholder={!running ? 'Message' : !busy ? 'The agent is working…' : delivery === 'steer' ? 'Steer the running turn…' : 'Queue a message…'}
          rows={1}
          disabled={disabled}
          aria-label="Message"
          data-testid="mobile-composer"
        />
        {speech && (
          <MicButton
            backend={speech}
            language={speechLanguage}
            onInterim={setInterim}
            onResult={onResult}
            onError={setMicError}
            disabled={disabled}
          />
        )}
        {busy && (
          <button
            type="button"
            className={`${styles.mic} ${styles.steer}`}
            data-on={delivery === 'steer' ? 'true' : undefined}
            onClick={() => setMode((m) => (m === 'steer' ? 'queue' : 'steer'))}
            aria-pressed={delivery === 'steer'}
            aria-label="Steer"
            title={
              attachments.length > 0
                ? 'A message with files is queued: it cannot be steered into the running turn.'
                : 'Steer: send into the running turn, with the next tool result. Back to Queue after each steered message.'
            }
            disabled={disabled || attachments.length > 0}
            data-testid="m-steer-toggle"
          >
            <SteerIcon />
          </button>
        )}
        {busy && (canSend || reading > 0) ? (
          // While it works, a message to send takes Stop's place; an empty composer shows Stop again.
          <button
            type="button"
            className={styles.send}
            onClick={() => void submit()}
            disabled={disabled || reading > 0}
            aria-label={delivery === 'steer' ? 'Steer' : 'Queue'}
            data-testid="mobile-send"
          >
            {delivery === 'steer' ? 'Steer' : 'Queue'}
          </button>
        ) : running ? (
          <button type="button" className={`${styles.send} ${styles.stop}`} onClick={() => void onStop()} aria-label="Stop">
            Stop
          </button>
        ) : (
          <button
            type="button"
            className={styles.send}
            onClick={() => void submit()}
            disabled={disabled || !canSend || reading > 0}
            aria-label="Send"
            data-testid="mobile-send"
          >
            ➤
          </button>
        )}
      </div>
    </>
  );
};

/**
 * What a busy chat holds and has not delivered yet, above the composer, each
 * with a cross to take it back while that is still possible (Claude Code
 * keeps what it was given).
 */
const QueuedStrip: React.FC<{ queued: QueuedMessage[]; onCancel: (id: string) => Promise<void> }> = ({ queued, onCancel }) => (
  <div className={styles.queuedStrip} data-testid="m-queued" aria-label="Waiting to be delivered">
    {queued.map((q) => (
      <div key={q.id} className={styles.queuedItem} data-testid="m-queued-item">
        <span className={styles.queuedMode} data-mode={q.mode}>{q.mode === 'steer' ? 'steer' : 'queued'}</span>
        {senderLabel(q.from, q.fromSessionId) && <span className={styles.userMark}>from {senderLabel(q.from, q.fromSessionId)}</span>}
        <span className={styles.queuedText}>{q.content}</span>
        {q.attachments ? <span className={styles.queuedNote}>+{q.attachments}</span> : null}
        {q.cancellable !== false ? (
          <button type="button" className={styles.chipRemove} onClick={() => void onCancel(q.id)} aria-label={`Take back: ${q.content.slice(0, 60)}`}>
            ×
          </button>
        ) : (
          <span className={styles.queuedNote}>sent</span>
        )}
      </div>
    ))}
  </div>
);

// ---- a question from the run ---------------------------------------

const Question: React.FC<{
  request: HumanInputRequest;
  onAnswer: (option: string | string[], params?: Record<string, unknown>) => Promise<void>;
}> = ({ request, onAnswer }) => {
  const [free, setFree] = useState('');
  const [chosen, setChosen] = useState<HumanInputOption | null>(null);
  const [params, setParams] = useState<Record<string, string>>({});
  const [invalid, setInvalid] = useState('');
  const options = request.options ?? [];
  // A question that takes several options: the names ticked so far.
  const [picked, setPicked] = useState<string[]>([]);
  const questionKey = `${request.executionId}\0${request.prompt}\0${options.map((o) => o.name).join('\0')}`;
  useEffect(() => { setPicked([]); }, [questionKey]);

  // Typed text as the values the run asked for (numbers, flags, JSON).
  const submit = (option: HumanInputOption) => {
    try {
      setInvalid('');
      void onAnswer(option.name, coerceWorkflowParams(option.requiredParams ?? [], params));
    } catch (err) {
      setInvalid(errorText(err));
    }
  };

  const pick = (o: HumanInputOption) => {
    if (o.requiredParams?.length) {
      setChosen(o);
      setParams({});
    } else {
      void onAnswer(o.name);
    }
  };

  return (
    <div className={styles.question} data-testid="mobile-question">
      <div className={styles.questionPrompt}>{request.prompt}</div>
      {chosen ? (
        <>
          <div className={styles.label}>{chosen.label}</div>
          {chosen.requiredParams!.map((p) => (
            <input
              key={p.name}
              className={styles.input}
              placeholder={p.label ?? p.name}
              value={params[p.name] ?? ''}
              onChange={(e) => setParams((prev) => ({ ...prev, [p.name]: e.target.value }))}
              aria-label={p.label ?? p.name}
            />
          ))}
          <div className={styles.options}>
            <button type="button" className={styles.option} onClick={() => submit(chosen)}>
              Submit
            </button>
            <button type="button" className={styles.secondary} onClick={() => setChosen(null)}>
              Back
            </button>
          </div>
          {invalid && <div className={styles.hint} role="alert">{invalid}</div>}
        </>
      ) : request.multiple && options.length > 0 ? (
        <>
          <div className={styles.options} role="group" aria-label="Choose any number of the options">
            {options.map((o) => {
              const on = picked.includes(o.name);
              return (
                <button
                  key={o.name}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  className={`${styles.option} ${on ? styles.optionOn : ''}`}
                  onClick={() => setPicked((prev) => (on ? prev.filter((n) => n !== o.name) : [...prev, o.name]))}
                  title={o.description}
                >
                  {on ? '☑' : '☐'} {o.label}
                </button>
              );
            })}
          </div>
          <div className={styles.options}>
            <button
              type="button"
              className={styles.option}
              disabled={picked.length === 0}
              onClick={() => void onAnswer(options.filter((o) => picked.includes(o.name)).map((o) => o.name))}
            >
              Submit{picked.length > 0 ? ` (${picked.length})` : ''}
            </button>
          </div>
        </>
      ) : options.length > 0 ? (
        <div className={styles.options}>
          {options.map((o) => (
            <button key={o.name} type="button" className={styles.option} onClick={() => pick(o)} title={o.description}>
              {o.label}
            </button>
          ))}
        </div>
      ) : (
        <div className={styles.composer} style={{ padding: 0, border: 0, background: 'transparent' }}>
          <input className={styles.input} value={free} onChange={(e) => setFree(e.target.value)} aria-label="Answer" />
          <button type="button" className={styles.send} onClick={() => void onAnswer(free)} disabled={!free.trim()}>
            Send
          </button>
        </div>
      )}
    </div>
  );
};

/**
 * A tool call waiting for approval, asked in the session once the dialog was
 * put off: the tool, why the reviewer stopped it, its arguments and the risks
 * over their thresholds, rather than the question's raw text. Without the
 * approvals stream (nothing known about the call) it is the plain question.
 */
const ApprovalQuestion: React.FC<{
  request: HumanInputRequest;
  onAnswer: (option: string | string[], params?: Record<string, unknown>) => Promise<void>;
}> = ({ request, onAnswer }) => {
  const { pending } = usePermissionApprovals();
  const options = request.options ?? [];
  const id = options.map((o) => /^permission:(?:allow|deny):(.+)$/.exec(o.name)?.[1]).find(Boolean);
  const row = pending.find((r) => r.id === id);
  if (!row) return <Question request={request} onAnswer={onAnswer} />;
  const over = risksOver(row);
  return (
    <div className={styles.question} data-testid="mobile-question">
      <div className={styles.questionPrompt}>
        <strong>Approve {row.tool.name}?</strong>
        <div>{row.reason}</div>
        <pre className={styles.approvalArgs} aria-label="Arguments">{JSON.stringify(row.tool.arguments, null, 2)}</pre>
        {over.length > 0 && <div className={styles.approvalRisks}>{over.map((r) => `${r.risk} ${r.score.toFixed(2)} > ${r.threshold}`).join(' · ')}</div>}
      </div>
      <div className={styles.options}>
        {options.map((o) => (
          <button key={o.name} type="button" className={styles.option} onClick={() => void onAnswer(o.name)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
};

// ---- Info tab ------------------------------------------------------

type ViewGoal = NonNullable<ReturnType<typeof useSessionStream>['state']['goal']>;

const InfoPanel: React.FC<{
  stream: ReturnType<typeof useSessionStream>;
  showReasoning: boolean;
  onToggleReasoning: () => void;
  title: string;
  onRenamed: (title: string) => void;
  directory?: string;
  onDirectoryChanged: (directory: string) => void;
  onBrowseFiles: () => void;
  /** Absent for a session that has no graph, or no output yet. */
  onShowGraph?: () => void;
  onShowOutput?: () => void;
  onDeleted?: () => void;
  onOpenSession?: (id: string) => void;
}> = ({ stream, showReasoning, onToggleReasoning, title, onRenamed, directory, onDirectoryChanged, onBrowseFiles, onShowGraph, onShowOutput, onDeleted, onOpenSession }) => {
  const { state, snapshot } = stream;
  const meta = (snapshot?.metadata ?? {}) as Record<string, unknown>;
  const reflectionTarget = reflectionTargetOf(meta);
  const followupTarget = followupTargetOf(meta);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  // A goal belongs to a top-level chat: native, or on Claude Code / Codex (the CLI's own /goal) or Mistral Agents (the server's). Antigravity has none.
  const agent = goalAgentOf(meta);
  const goalable = snapshot?.type === 'chat' && chatHasGoal(meta) && !meta.parentSessionId;
  // What the user just set, until the stream reports the change itself.
  const [setGoal, setSetGoal] = useState<ChatGoal | null | undefined>(undefined);
  useEffect(() => setSetGoal(undefined), [state.goal]);
  const goal = setGoal !== undefined ? setGoal : state.goal !== undefined ? state.goal : (meta.goal as ChatGoal | undefined) ?? null;
  // A native chat runs on a connection it can be moved off, also mid-turn.
  const switchable = snapshot?.type === 'chat' && !meta.externalProvider;
  const [switching, setSwitching] = useState(false);
  const [movedTo, setMovedTo] = useState<SwitchedConnection | null>(null);
  const connectionId = movedTo?.connectionId ?? str(meta.connectionId);
  const model = movedTo ? movedTo.model : str(meta.model);
  const busy = state.status === 'running' || state.status === 'waiting-input';
  // Read again when a turn starts or ends, and when the chat moves to another connection.
  const { info } = useSessionInfo(snapshot?.id, `${state.status} ${connectionId ?? ''} ${model ?? ''}`);
  // A chat on a coding agent: its model and effort change, not its connection.
  const agentProvider = snapshot?.type === 'chat' && isCodingProvider(meta.externalProvider) ? meta.externalProvider : undefined;
  const projectId = str(meta.projectId) ?? 'general';
  // Names for "Filed under": the registry, read once (ids stand in until it answers).
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  useEffect(() => {
    let live = true;
    listProjects(true).then((list) => { if (live) setProjects(list); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return (
    <>
      {goalable && snapshot && (
        <div className={styles.goalRow}>
          <GoalControl sessionId={snapshot.id} goal={goal} onChange={setSetGoal} agent={agent} />
          {goal && <span className={styles.goalText}>{goal.text}</span>}
        </div>
      )}
      <dl className={styles.kv}>
        <dt>Status</dt>
        <dd>
          <span className={styles.status} data-status={state.status}>
            {state.status}
          </span>
        </dd>
        {state.currentState && (
          <>
            <dt>State</dt>
            <dd>{state.currentState}</dd>
          </>
        )}
        {state.usage?.totalTokens != null && (
          <>
            <dt>Context</dt>
            <dd>
              {state.usage.totalTokens.toLocaleString()} tokens
              {state.usage.usagePercent != null ? ` (${Math.round(state.usage.usagePercent)}%)` : ''}
            </dd>
          </>
        )}
        {info && (
          <>
            <dt>Started</dt>
            <dd>{jobTime(info.startedAt)}</dd>
            <dt>Turns</dt>
            <dd>{turnsLabel(info)}</dd>
          </>
        )}
        {(str(meta.projectId) || str(meta.taskId)) && (
          <>
            <dt>Filed under</dt>
            <dd>
              {scopeLabel(projects, { projectId: str(meta.projectId), taskId: str(meta.taskId) })}
            </dd>
          </>
        )}
        {directory && !switchable && (
          <>
            <dt>Directory</dt>
            <dd>{directory}</dd>
          </>
        )}
        {(info || connectionId || model) && (
          <>
            <dt>Connection</dt>
            <dd>{[info ? connectionLabel(info) : connectionId, info ? info.model : model].filter(Boolean).join(' · ')}</dd>
          </>
        )}
        <dt>Session</dt>
        <dd>{snapshot?.id ?? '…'}</dd>
      </dl>
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} onClick={onToggleReasoning} aria-pressed={showReasoning}>
          {showReasoning ? 'Hide reasoning' : 'Show reasoning'}
        </button>
        {snapshot?.type === 'chat' && (
          <button type="button" className={styles.secondary} onClick={() => void stream.compact()} disabled={state.status === 'running'}>
            Compact context
          </button>
        )}
        {snapshot?.type === 'workflow' && state.status !== 'running' && (
          <button type="button" className={styles.secondary} onClick={() => void stream.resume()}>
            Resume
          </button>
        )}
        {state.status === 'running' && (
          <button type="button" className={`${styles.secondary}`} onClick={() => void stream.interrupt()}>
            Stop
          </button>
        )}
        {switchable && snapshot && (
          <button type="button" className={styles.secondary} onClick={() => setSwitching((v) => !v)} aria-expanded={switching}>
            Change connection
          </button>
        )}
      </div>
      {/* Any session can be reflected on; a run cannot be nudged, but it can be read. */}
      {snapshot && !reflectionTarget && (
        <div className={styles.actions}>
          <ReflectControl sessionId={snapshot.id} onOpenSession={onOpenSession} inline buttonClassName={styles.secondary} />
        </div>
      )}
      {snapshot && snapshot.type === 'chat' && !reflectionTarget && (
        <div className={styles.actions}>
          <FollowupControl
            sessionId={snapshot.id}
            currentConnectionId={connectionId}
            running={busy}
            onOpenSession={onOpenSession}
            inline
            buttonClassName={styles.secondary}
          />
        </div>
      )}
      {reflectionTarget && <ReflectionBanner target={reflectionTarget} onOpenSession={onOpenSession} />}
      {followupTarget && <FollowupBanner target={followupTarget} onOpenSession={onOpenSession} />}
      {switching && snapshot && (
        <ConnectionSwitcher
          sessionId={snapshot.id}
          connectionId={connectionId}
          running={busy}
          onSwitched={(to) => { setMovedTo(to); setSwitching(false); }}
          onCancel={() => setSwitching(false)}
        />
      )}
      {snapshot && agentProvider && (
        <AgentModelEditor sessionId={snapshot.id} provider={agentProvider} model={str(meta.model)} effort={str(meta.effort)} running={busy} />
      )}
      {snapshot?.type === 'chat' && <TitleEditor sessionId={snapshot.id} title={title} onChanged={onRenamed} />}
      {snapshot && switchable && (
        <DirectoryEditor sessionId={snapshot.id} directory={directory} running={busy} onChanged={onDirectoryChanged} />
      )}
      {(onShowGraph || onShowOutput) && (
        <div className={styles.actions}>
          {onShowGraph && <button type="button" className={styles.secondary} onClick={onShowGraph}>Workflow graph</button>}
          {onShowOutput && <button type="button" className={styles.secondary} onClick={onShowOutput}>View output</button>}
        </div>
      )}
      {directory && (
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={onBrowseFiles} data-testid="m-browse-files">
            Browse files
          </button>
        </div>
      )}
      {snapshot && <SessionDeliverables sessionId={snapshot.id} />}
      {snapshot && (
        <div className={styles.infoArtifacts}>
          <RecentArtifacts projectId={projectId} taskId={str(meta.taskId)} limit={10} />
        </div>
      )}
      {state.error && <div className={`${styles.line} ${styles.lineError}`}>{state.error}</div>}
      {snapshot && onDeleted && <DeleteSessionButton sessionId={snapshot.id} onDeleted={onDeleted} />}
    </>
  );
};

export default MobileSessionView;
