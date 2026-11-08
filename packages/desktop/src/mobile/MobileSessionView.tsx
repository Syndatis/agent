/**
 * One session on a phone: Chat / Steps / Info tabs above a composer with a
 * microphone. Everything a run can ask of the user — a question with
 * options, an interrupt, a resume — is reachable with a thumb.
 */
import type { ChatGoal, HumanInputOption, HumanInputRequest } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import ConnectionSwitcher, { type SwitchedConnection } from '../components/ConnectionSwitcher';
import GoalControl from '../components/GoalControl';
import ProjectDashboardLink from '../components/ProjectDashboardLink';
import type { SpeechBackend } from '../lib/speech';

import { BackIcon } from './icons';
import { MicButton } from './MicButton';
import styles from './mobile.module.css';
import { ChatList, StepsTree, delegationCount, type TranscriptOptions } from './MobileTranscript';
import { SessionDeliverables } from './SessionDeliverables';
import { useSessionStream } from './useSessionStream';

export type SessionTab = 'chat' | 'steps' | 'info';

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
}) => {
  const stream = useSessionStream(sessionId);
  const { state } = stream;
  const [tab, setTab] = useState<SessionTab>('chat');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const options = useMemo<TranscriptOptions>(() => ({ showReasoning, sessionId }), [showReasoning, sessionId]);

  useEffect(() => {
    setTab('chat');
    setOpen(new Set());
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
  const title = titleOverride || stream.snapshot?.title?.trim() || (stream.snapshot?.type === 'workflow' ? 'Workflow' : 'Chat');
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
      {tab === 'info' && (
        <div className={styles.scroll} role="tabpanel">
          <InfoPanel stream={stream} showReasoning={showReasoning} onToggleReasoning={onToggleReasoning} />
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
  onSend: (text: string) => Promise<void>;
  onStop: () => Promise<void>;
}> = ({ disabled, running, speech, speechLanguage, onSend, onStop }) => {
  const [draft, setDraft] = useState('');
  const [interim, setInterim] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  const shown = interim ? `${draft}${draft && !draft.endsWith(' ') ? ' ' : ''}${interim}` : draft;

  const submit = useCallback(async () => {
    const text = draft.trim();
    if (!text || running) return;
    setDraft('');
    await onSend(text);
  }, [draft, onSend, running]);

  const onResult = useCallback((text: string) => {
    setInterim('');
    setDraft((d) => (d && !d.endsWith(' ') ? `${d} ${text}` : `${d}${text}`));
  }, []);

  return (
    <>
      {micError && (
        <div className={styles.hint} role="status">
          {micError}
        </div>
      )}
      <div className={styles.composer}>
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
            disabled={disabled || !draft.trim()}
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
}> = ({ stream, showReasoning, onToggleReasoning }) => {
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
        {str(meta.projectDirectory) && (
          <>
            <dt>Directory</dt>
            <dd>{str(meta.projectDirectory)}</dd>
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
          running={state.status === 'running' || state.status === 'waiting-input'}
          onSwitched={(to) => { setMovedTo(to); setSwitching(false); }}
          onCancel={() => setSwitching(false)}
        />
      )}
      {snapshot && <SessionDeliverables sessionId={snapshot.id} />}
      {state.workflowOutput && (
        <pre className={`${styles.pre} ${styles.output}`}>{state.workflowOutput}</pre>
      )}
      {state.error && <div className={`${styles.line} ${styles.lineError}`}>{state.error}</div>}
    </>
  );
};

export default MobileSessionView;
