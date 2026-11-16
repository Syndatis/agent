/**
 * One session on a phone: Chat / Steps / TODO / Info tabs above a composer
 * with a microphone and attachments (a photo from the camera, images or
 * audio from the phone). Everything a run can ask of the user — a question
 * with options, an interrupt, a resume — is reachable with a thumb, and so is
 * what the desktop's session bar offers: goal, connection, model, working
 * directory, title, files, deliverables, artifacts, compaction, deletion.
 */
import type { ChatGoal, HumanInputOption, HumanInputRequest, SessionAttachment } from '@syndatis-agent/session-view';
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import ConnectionSwitcher, { type SwitchedConnection } from '../components/ConnectionSwitcher';
import GoalControl from '../components/GoalControl';
import ProjectDashboardLink from '../components/ProjectDashboardLink';
import RecentArtifacts from '../components/RecentArtifacts';
import TodoPanel from '../components/TodoPanel';
import { useTodoList } from '../hooks/useTodoList';
import type { SpeechBackend } from '../lib/speech';
import { todoCallFinished } from '../lib/todo-events';

import { ATTACHMENT_LIMITS, attachmentsProblem, readAttachment } from './attachments';
import { AttachIcon, BackIcon } from './icons';
import { MicButton } from './MicButton';
import styles from './mobile.module.css';
import { ChatList, StepsTree, delegationCount, type TranscriptOptions } from './MobileTranscript';
import { AgentModelEditor, DeleteSessionButton, DirectoryEditor, TitleEditor } from './SessionActions';
import { SessionDeliverables } from './SessionDeliverables';
import { useBackClose } from './useBackClose';
import { useSessionStream } from './useSessionStream';

const ProjectFolderView = lazy(() => import('../components/ProjectFolderView'));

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
}) => {
  // The TODO list this session works in; a finished TODO call is the earliest sign it moved.
  const todo = useTodoList(sessionId);
  const pendingTodoCalls = useRef(new Set<string>());
  const refreshTodoSoon = todo.refreshSoon;
  const onEvent = useCallback((event: { type?: string; data?: unknown }) => {
    if (todoCallFinished(pendingTodoCalls.current, event)) refreshTodoSoon();
  }, [refreshTodoSoon]);
  const stream = useSessionStream(sessionId, { onEvent });
  const { state } = stream;
  // What the Info tab changed, until a reload of the session brings it.
  const [renamed, setRenamed] = useState<string>();
  const [movedDir, setMovedDir] = useState<string>();
  const [filesOpen, setFilesOpen] = useState(false);
  const closeFiles = useBackClose(filesOpen, () => setFilesOpen(false));
  const [tab, setTab] = useState<SessionTab>('chat');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const options = useMemo<TranscriptOptions>(() => ({ showReasoning, sessionId }), [showReasoning, sessionId]);

  useEffect(() => {
    setTab('chat');
    setOpen(new Set());
    setRenamed(undefined);
    setMovedDir(undefined);
    setFilesOpen(false);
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
  const title = titleOverride || renamed || stream.snapshot?.title?.trim() || (stream.snapshot?.type === 'workflow' ? 'Workflow' : 'Chat');
  const meta = (stream.snapshot?.metadata ?? {}) as Record<string, unknown>;
  const directory = movedDir ?? (typeof meta.projectDirectory === 'string' && meta.projectDirectory ? meta.projectDirectory : undefined);
  const todoOpen = todo.state.snapshot?.counts.open ?? 0;

  if (filesOpen && directory) {
    return (
      <div className={styles.screen} data-testid="m-files">
        <header className={styles.topBar}>
          <button type="button" className={styles.iconButton} onClick={closeFiles} aria-label="Back">
            <BackIcon />
          </button>
          <div className={styles.topTitle}>
            Files
            <span className={styles.topSub}>{directory}</span>
          </div>
        </header>
        <div className={styles.filesBody}>
          <Suspense fallback={<div className={styles.empty}>Loading…</div>}>
            <ProjectFolderView root={directory} sessionId={sessionId} />
          </Suspense>
        </div>
      </div>
    );
  }

  const goal = state.goal !== undefined ? state.goal : ((stream.snapshot?.metadata as { goal?: ViewGoal } | undefined)?.goal ?? null);
  const steps = delegationCount(state);

  return (
    <div className={styles.screen} data-testid="mobile-session">
      <header className={styles.topBar}>
        {onBack && (
          <button type="button" className={styles.iconButton} onClick={onBack} aria-label="Back">
            <BackIcon />
          </button>
        )}
        <div className={styles.topTitle}>
          {title}
          <span className={styles.topSub}>
            {state.status}
            {state.currentState ? ` · ${state.currentState}` : ''}
            {state.usage?.totalTokens != null ? ` · ${fmtTokens(state.usage.totalTokens)} tok` : ''}
            {goal ? ` · goal ${goal.state === 'on' && goal.stoppedAt ? 'on hold' : goal.state}` : ''}
          </span>
          {stream.snapshot && onOpenProject && <ProjectDashboardLink session={stream.snapshot} onOpenProject={onOpenProject} />}
        </div>
        {running && (
          <button type="button" className={styles.iconButton} onClick={() => void stream.interrupt()} aria-label="Stop the run">
            ■
          </button>
        )}
      </header>

      <div className={styles.tabs} role="tablist">
        <TabButton id="chat" current={tab} onSelect={setTab} label="Chat" />
        <TabButton id="steps" current={tab} onSelect={setTab} label="Steps" count={steps} />
        <TabButton id="todo" current={tab} onSelect={setTab} label="TODO" count={todoOpen} />
        <TabButton id="info" current={tab} onSelect={setTab} label="Info" />
      </div>

      {stream.error && (
        <div className={styles.banner} role="alert">
          <span>{stream.error}</span>
          <button type="button" className={styles.secondary} onClick={stream.clearError}>
            ✕
          </button>
        </div>
      )}

      {tab === 'chat' && (
        <div className={styles.relative} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <div className={styles.scroll} ref={scrollRef} onScroll={onScroll} role="tabpanel" style={{ flex: 1 }}>
            {stream.loading ? (
              <div className={styles.empty}>Loading…</div>
            ) : (
              <ChatList key={sessionId} state={state} options={options} onOpenDelegation={openDelegation} />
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
        <div className={styles.scroll} role="tabpanel">
          <StepsTree state={state} options={options} open={open} onToggle={toggle} />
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
            onBrowseFiles={() => setFilesOpen(true)}
            onDeleted={onDeleted}
          />
        </div>
      )}

      {state.awaitingInput && <Question request={state.awaitingInput} onAnswer={stream.answer} />}

      {tab === 'chat' && !state.awaitingInput && (
        <Composer
          disabled={stream.loading || stream.replaying}
          running={running}
          speech={speech}
          speechLanguage={speechLanguage}
          onSend={stream.send}
          onStop={stream.interrupt}
        />
      )}
    </div>
  );
};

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

const Composer: React.FC<{
  disabled: boolean;
  running: boolean;
  speech: SpeechBackend | null;
  speechLanguage?: string;
  onSend: (text: string, attachments?: SessionAttachment[]) => Promise<boolean>;
  onStop: () => Promise<void>;
}> = ({ disabled, running, speech, speechLanguage, onSend, onStop }) => {
  const [draft, setDraft] = useState('');
  const [interim, setInterim] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<SessionAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const [attachMenu, setAttachMenu] = useState(false);
  const shown = interim ? `${draft}${draft && !draft.endsWith(' ') ? ' ' : ''}${interim}` : draft;
  const canSend = !!draft.trim() || attachments.length > 0;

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
    if ((!text && attachments.length === 0) || running || reading > 0) return;
    const whole = attachmentsProblem(attachments);
    if (whole) {
      setAttachError(whole);
      return;
    }
    const sent = attachments;
    setDraft('');
    setAttachments([]);
    setAttachError(null);
    // A failed send gives the files back for a retry; the text is in the banner's message.
    if (!(await onSend(text, sent.length > 0 ? sent : undefined))) {
      setAttachments(sent);
      setDraft((d) => d || text);
    }
  }, [attachments, draft, onSend, reading, running]);

  const onResult = useCallback((text: string) => {
    setInterim('');
    setDraft((d) => (d && !d.endsWith(' ') ? `${d} ${text}` : `${d}${text}`));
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
        <textarea
          className={styles.textarea}
          data-interim={interim ? 'true' : undefined}
          value={shown}
          onChange={(e) => {
            setInterim('');
            setDraft(e.target.value);
          }}
          placeholder={running ? 'The agent is working…' : 'Message'}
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
        {running ? (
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

// ---- a question from the run ---------------------------------------

const Question: React.FC<{
  request: HumanInputRequest;
  onAnswer: (option: string, params?: Record<string, unknown>) => Promise<void>;
}> = ({ request, onAnswer }) => {
  const [free, setFree] = useState('');
  const [chosen, setChosen] = useState<HumanInputOption | null>(null);
  const [params, setParams] = useState<Record<string, string>>({});
  const options = request.options ?? [];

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
      <div>{request.prompt}</div>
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
            <button type="button" className={styles.option} onClick={() => void onAnswer(chosen.name, params)}>
              Submit
            </button>
            <button type="button" className={styles.secondary} onClick={() => setChosen(null)}>
              Back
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
  onDeleted?: () => void;
}> = ({ stream, showReasoning, onToggleReasoning, title, onRenamed, directory, onDirectoryChanged, onBrowseFiles, onDeleted }) => {
  const { state, snapshot } = stream;
  const meta = (snapshot?.metadata ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  // A goal belongs to a top-level native chat.
  const goalable = snapshot?.type === 'chat' && !meta.externalProvider && !meta.parentSessionId;
  // What the user just set, until the stream reports the change itself.
  const [setGoal, setSetGoal] = useState<ChatGoal | null | undefined>(undefined);
  useEffect(() => setSetGoal(undefined), [state.goal]);
  const goal = (setGoal !== undefined ? setGoal : state.goal !== undefined ? state.goal : (meta.goal as ChatGoal | undefined) ?? null) as ChatGoal | null;
  // A native chat runs on a connection it can be moved off, also mid-turn.
  const switchable = snapshot?.type === 'chat' && !meta.externalProvider;
  const [switching, setSwitching] = useState(false);
  const [movedTo, setMovedTo] = useState<SwitchedConnection | null>(null);
  const connectionId = movedTo?.connectionId ?? str(meta.connectionId);
  const model = movedTo ? movedTo.model : str(meta.model);
  const busy = state.status === 'running' || state.status === 'waiting-input';
  // A chat on Claude Code or Codex: its model and effort change, not its connection.
  const agentProvider = snapshot?.type === 'chat' && (meta.externalProvider === 'claude-code' || meta.externalProvider === 'codex')
    ? (meta.externalProvider as 'claude-code' | 'codex')
    : undefined;
  const projectId = str(meta.projectId) ?? 'general';
  return (
    <>
      {goalable && snapshot && (
        <div className={styles.goalRow}>
          <GoalControl sessionId={snapshot.id} goal={goal} onChange={setSetGoal} />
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
        {(str(meta.projectId) || str(meta.taskId)) && (
          <>
            <dt>Filed under</dt>
            <dd>
              {str(meta.projectId) ?? 'general'} / {str(meta.taskId) ?? 'default'}
            </dd>
          </>
        )}
        {directory && !switchable && (
          <>
            <dt>Directory</dt>
            <dd>{directory}</dd>
          </>
        )}
        {switchable && (connectionId || model) && (
          <>
            <dt>Connection</dt>
            <dd>{[connectionId, model].filter(Boolean).join(' · ')}</dd>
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
      {state.workflowOutput && (
        <pre className={`${styles.pre} ${styles.output}`}>{state.workflowOutput}</pre>
      )}
      {state.error && <div className={`${styles.line} ${styles.lineError}`}>{state.error}</div>}
      {snapshot && onDeleted && <DeleteSessionButton sessionId={snapshot.id} onDeleted={onDeleted} />}
    </>
  );
};

export default MobileSessionView;
