/**
 * WorkflowEditor - LLM-driven editor with a live workflow graph.
 *
 * Two-pane layout: chat on the left (transcript + composer), graph on
 * the right. Edits flow either through the LLM (which calls structured
 * tools server-side) or through the property-editor modal (which posts
 * back to /api/workflow-editor/:id/edits). All mutations broadcast over
 * SSE so the visual graph stays in sync without polling.
 */

import Add from '@mui/icons-material/Add';
import Download from '@mui/icons-material/Download';
import FileUpload from '@mui/icons-material/FileUpload';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Psychology from '@mui/icons-material/Psychology';
import type { StateConfig } from '@syndatis-agent/core/types';
import { usableTextConnections } from '@syndatis-agent/core/types/connection';
import type { WorkflowParameter } from '@syndatis-agent/core/types/state-machine';
import type { ExecutionSettings } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useShowReasoning } from '../hooks/useShowReasoning';
import {
  ConnectionConfig,
  SessionEvent,
  StateGraphConfig,
  WorkflowEditorMessage,
  WorkflowEditorSnapshot,
  applyWorkflowEdit,
  createWorkflowEditor,
  deleteWorkflowEditor,
  getConnections,
  listWorkflows,
  saveWorkflowEditor,
  sendWorkflowEditorMessage,
  setWorkflowEditorDraft,
  subscribeWorkflowEditor,
  testRunWorkflowEditor,
} from '../lib/api';
import { coerceWorkflowParams, missingWorkflowParams } from '../lib/workflow-params';

import ActionButton from './ActionButton';
import AgentSessionView from './AgentSessionView';
import ExecutionSelector from './ExecutionSelector';
import Message from './Message';
import ModalBackdrop from './ModalBackdrop';
import Select from './Select';
import { WorkflowStateModal } from './stateeditor/StateModal';
import styles from './WorkflowEditor.module.css';
import WorkflowGraphView from './WorkflowGraphView';
import WorkflowParamInput from './WorkflowParamInput';

// Stable empty set passed to WorkflowGraphView's visitedStates prop. The
// editor doesn't track visited states (there's no live execution), but a
// fresh `new Set()` per render breaks WorkflowGraphView's memoization.
const EMPTY_VISITED_STATES: Set<string> = new Set();

/**
 * Append a non-streaming message AND close any in-flight assistant
 * streaming bubble in the same update. Without closing, post-tool tokens
 * keep growing the OLD bubble, which sits above the system message that
 * just landed — visually putting the assistant's "after the tool ran"
 * text above the tool annotation it logically follows.
 */
function appendAfterClosingStream(prev: UIMessage[], next: UIMessage): UIMessage[] {
  const closed = prev.some((m) => m.streaming)
    ? prev.map((m) => (m.streaming ? { ...m, streaming: false } : m))
    : prev;
  return [...closed, next];
}

/**
 * The `update_state` updates for an edit of one state: the edited fields,
 * and `null` for each field the user cleared (or an old type's field after a
 * type change), which the editor removes. A field left out would be kept.
 */
export function stateUpdates(original: StateConfig, updated: StateConfig): Record<string, unknown> {
  const updates: Record<string, unknown> = { ...updated };
  for (const key of Object.keys(original)) {
    if (key !== 'name' && updates[key] === undefined) updates[key] = null;
  }
  return updates;
}

interface WorkflowEditorProps {
  onClose: () => void;
}

interface UIMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool' | 'error';
  content: string;
  timestamp: string;
  /**
   * True while this assistant bubble is being live-fed by `token` SSE
   * events. Reset by `message_assistant` / `done` / `error`. Lives on the
   * message instead of a parallel ref so streaming-aware logic can read
   * it from React state in updater closures (refs and updaters race in
   * StrictMode dev — refs assigned inside an updater can be read back as
   * a different value during the StrictMode replay invocation).
   */
  streaming?: boolean;
  /**
   * Reasoning / thinking text accreted from `reasoning_token` SSE
   * events on this turn. Rendered through the shared Message component
   * with the same hide-toggle behaviour as the chat surface.
   */
  thinking?: string;
}

const PARAM_RE = /\$\{([a-zA-Z_][a-zA-Z0-9_-]*)(?::-[^}]*)?\}/g;

function extractParamNames(config: StateGraphConfig): string[] {
  const names = new Set<string>();
  const walk = (val: unknown) => {
    if (typeof val === 'string') {
      let m: RegExpExecArray | null;
      PARAM_RE.lastIndex = 0;
      while ((m = PARAM_RE.exec(val)) !== null) names.add(m[1]);
      return;
    }
    if (Array.isArray(val)) {
      for (const v of val) walk(v);
      return;
    }
    if (val && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) walk(v);
    }
  };
  walk(config);
  // iterationCount is auto-injected by the StateMachineAgent; don't ask
  // the user for it.
  names.delete('iterationCount');
  return Array.from(names).sort();
}

const WorkflowEditor: React.FC<WorkflowEditorProps> = ({ onClose }) => {
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [workflows, setWorkflows] = useState<Array<{ id: string; config: StateGraphConfig }>>([]);
  const [selectedConnectionId, setSelectedConnectionId] = useState('');
  const [baseWorkflowId, setBaseWorkflowId] = useState<string>('');
  const [draftName, setDraftName] = useState('Untitled Workflow');
  const [bootstrapping, setBootstrapping] = useState(true);

  const [editorId, setEditorId] = useState<string | null>(null);
  const [draft, setDraft] = useState<StateGraphConfig | null>(null);
  const [validation, setValidation] = useState<{ isValid: boolean; issues: string[] }>({
    isValid: true,
    issues: [],
  });
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [composerValue, setComposerValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const [editingState, setEditingState] = useState<StateConfig | null>(null);
  const [showTestRun, setShowTestRun] = useState(false);
  const [testRunSessionId, setTestRunSessionId] = useState<string | null>(null);
  const [showReasoning, setShowReasoning] = useShowReasoning();

  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([getConnections(), listWorkflows()])
      .then(([conns, ws]) => {
        if (cancelled) return;
        // A workflow's states, its default and its test run all need an executor: no CLI connections.
        const usable = usableTextConnections(conns);
        setConnections(usable);
        setWorkflows(ws);
        if (usable.length > 0) setSelectedConnectionId(usable[0].id);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load editor data');
      })
      .finally(() => {
        if (!cancelled) setBootstrapping(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!editorId) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    (async () => {
      try {
        const unsub = await subscribeWorkflowEditor(editorId, (event) => {
          if (cancelled) return;
          handleEvent(event);
        });
        // Closed during the subscribe round trip: the cleanup below already ran.
        if (cancelled) unsub();
        else unsubscribe = unsub;
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to subscribe to editor stream');
        }
      }
    })();
    return () => {
      cancelled = true;
      if (unsubscribe) unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorId]);

  // The server keeps an editor session (its executor, history and test run)
  // until it is deleted: every way out of the editor deletes it once.
  const liveEditorRef = useRef<string | null>(null);
  const closeEditorSession = useCallback(() => {
    const id = liveEditorRef.current;
    if (!id) return;
    liveEditorRef.current = null;
    void deleteWorkflowEditor(id).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!editorId) return;
    liveEditorRef.current = editorId;
    return closeEditorSession;
  }, [editorId, closeEditorSession]);

  // The draft as last saved (or as the session started): closing asks
  // before discarding anything changed since.
  const savedDraftRef = useRef<string | null>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const seedFromSnapshot = useCallback((snapshot: WorkflowEditorSnapshot) => {
    setDraft(snapshot.draft);
    setValidation(snapshot.validation);
    setMessages(
      snapshot.messages.map((m: WorkflowEditorMessage, i: number) => ({
        id: `seed-${i}`,
        role: (m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'system'),
        content: m.content,
        timestamp: m.timestamp,
      })),
    );
  }, []);

  const handleEvent = useCallback((event: SessionEvent) => {
    switch (event.type) {
      case 'message_user': {
        const data = event.data as Record<string, unknown>;
        const ts = String(data.timestamp ?? new Date().toISOString());
        setMessages((m) => {
          // dedupe with optimistic echo
          const last = m[m.length - 1];
          if (last && last.role === 'user' && last.content === data.content && Math.abs(new Date(last.timestamp).getTime() - new Date(ts).getTime()) < 5000) {
            return m;
          }
          return [...m, { id: `u-${ts}`, role: 'user', content: String(data.content ?? ''), timestamp: ts }];
        });
        break;
      }
      case 'message_assistant': {
        const data = event.data as Record<string, unknown>;
        const ts = new Date().toISOString();
        const fullContent = String(data.content ?? '');
        const finalThinking =
          typeof data.thinking === 'string' ? (data.thinking as string) : undefined;
        setMessages((m) => {
          // Finalize the live-streaming bubble in place (overwrite its
          // content with the server's canonical text, clear streaming).
          // We search BACK from the end, skipping non-assistant messages
          // (system / tool annotations from graph_updated events that
          // landed mid-turn), so the final assistant text always lands in
          // the bubble we built, never in a fresh one.
          for (let i = m.length - 1; i >= 0; i--) {
            const msg = m[i];
            if (!msg.streaming) continue;
            if (msg.role !== 'assistant') continue;
            const next = [...m];
            next[i] = {
              ...msg,
              content: fullContent || msg.content,
              thinking: finalThinking ?? msg.thinking,
              streaming: false,
              timestamp: ts,
            };
            return next;
          }
          // No streaming bubble (the LLM chose not to stream this turn) —
          // append the canonical message as-is.
          return [
            ...m,
            {
              id: `a-${ts}`,
              role: 'assistant',
              content: fullContent,
              thinking: finalThinking,
              timestamp: ts,
            },
          ];
        });
        // Do NOT clear `sending` here. The editor's auto-validation loop
        // can fire multiple message_assistant events per turn (one per
        // correction round); only `done` / `error` mean the user is back
        // in control. If we released the composer on each round the user
        // could send another message or click Save while the LLM is
        // about to stream a correction.
        break;
      }
      case 'token': {
        const delta = String((event.data as Record<string, unknown>).delta ?? '');
        if (!delta) break;
        setMessages((m) => {
          // Append to whichever assistant message is currently flagged as
          // streaming, even if non-assistant messages (system / tool
          // annotations) have been appended after it. Searching by
          // `streaming === true` instead of "last in array" means hidden
          // reasoning chunks that fire `message_assistant` mid-turn
          // (which we no longer emit but might in future) — and any
          // out-of-order interleaving of system events — never split the
          // bubble. State-on-the-message also avoids ref/StrictMode races
          // where a ref written inside an updater is read back stale on
          // the StrictMode replay invocation.
          for (let i = m.length - 1; i >= 0; i--) {
            const msg = m[i];
            if (!msg.streaming) continue;
            if (msg.role !== 'assistant') continue;
            const next = [...m];
            next[i] = { ...msg, content: msg.content + delta };
            return next;
          }
          return [
            ...m,
            {
              id: `a-stream-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              role: 'assistant',
              content: delta,
              timestamp: new Date().toISOString(),
              streaming: true,
            },
          ];
        });
        break;
      }
      case 'reasoning_token': {
        const delta = String((event.data as Record<string, unknown>).delta ?? '');
        if (!delta) break;
        setMessages((m) => {
          for (let i = m.length - 1; i >= 0; i--) {
            const msg = m[i];
            if (!msg.streaming) continue;
            if (msg.role !== 'assistant') continue;
            const next = [...m];
            next[i] = { ...msg, thinking: (msg.thinking ?? '') + delta };
            return next;
          }
          // No streaming bubble yet — open one with empty content so the
          // "thinking…" indicator can render while reasoning streams.
          return [
            ...m,
            {
              id: `a-stream-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              role: 'assistant',
              content: '',
              thinking: delta,
              timestamp: new Date().toISOString(),
              streaming: true,
            },
          ];
        });
        break;
      }
      case 'tool_call': {
        // Surface tool calls inline alongside the assistant turn so the
        // editor's chat history matches the unified chat surface (the
        // server-side editor session already runs structured edit tools
        // — those changes still arrive via `graph_updated`, but the user
        // sees the tool name + arguments here for observability).
        const data = event.data as Record<string, unknown>;
        const name = String(data.name ?? data.toolName ?? 'tool');
        const argStr = (() => {
          const a = (data.arguments ?? data.args) as unknown;
          if (a == null) return '';
          if (typeof a === 'string') return a;
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        })();
        setMessages((m) =>
          appendAfterClosingStream(m, {
            id: `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'system',
            content: `🔧 ${name}${argStr ? ` ${argStr.slice(0, 200)}${argStr.length > 200 ? '…' : ''}` : ''}`,
            timestamp: new Date().toISOString(),
          }),
        );
        break;
      }
      case 'graph_updated': {
        const data = event.data as Record<string, unknown>;
        if (data.draft) setDraft(data.draft as StateGraphConfig);
        if (data.validation) setValidation(data.validation as { isValid: boolean; issues: string[] });
        if (data.message) {
          setMessages((m) =>
            appendAfterClosingStream(m, {
              id: `sys-${Date.now()}`,
              role: 'system',
              content: `🛠 ${data.tool}: ${data.message}`,
              timestamp: new Date().toISOString(),
            }),
          );
        }
        break;
      }
      case 'editor_error': {
        const data = event.data as Record<string, unknown>;
        setMessages((m) =>
          appendAfterClosingStream(m, {
            id: `err-${Date.now()}`,
            role: 'error',
            content: `${data.tool}: ${data.error ?? 'edit rejected'}`,
            timestamp: new Date().toISOString(),
          }),
        );
        if (data.validation) setValidation(data.validation as { isValid: boolean; issues: string[] });
        break;
      }
      case 'progress': {
        const data = event.data as Record<string, unknown>;
        if (data.message) {
          setMessages((m) =>
            appendAfterClosingStream(m, {
              id: `p-${Date.now()}`,
              role: 'system',
              content: String(data.message),
              timestamp: new Date().toISOString(),
            }),
          );
        }
        break;
      }
      case 'done':
        setMessages((m) =>
          m.some((msg) => msg.streaming)
            ? m.map((msg) => (msg.streaming ? { ...msg, streaming: false } : msg))
            : m,
        );
        setSending(false);
        break;
      case 'error': {
        const data = event.data as Record<string, unknown>;
        setError(String(data.error ?? 'Editor error'));
        setMessages((m) =>
          m.some((msg) => msg.streaming)
            ? m.map((msg) => (msg.streaming ? { ...msg, streaming: false } : msg))
            : m,
        );
        setSending(false);
        break;
      }
      default:
        break;
    }
  }, []);

  const handleStart = async () => {
    if (!selectedConnectionId) {
      setError('Select a connection first');
      return;
    }
    setError(null);
    setBootstrapping(true);
    try {
      const result = await createWorkflowEditor({
        connectionId: selectedConnectionId,
        baseWorkflowId: baseWorkflowId || undefined,
        draftName: baseWorkflowId ? undefined : draftName,
      });
      seedFromSnapshot(result.snapshot);
      savedDraftRef.current = JSON.stringify(result.snapshot.draft);
      setEditorId(result.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start editor');
    } finally {
      setBootstrapping(false);
    }
  };

  const handleSendMessage = async () => {
    if (!editorId) return;
    const text = composerValue.trim();
    if (!text || sending) return;
    const ts = new Date().toISOString();
    setMessages((m) => [...m, { id: `u-${ts}`, role: 'user', content: text, timestamp: ts }]);
    setComposerValue('');
    setSending(true);
    try {
      await sendWorkflowEditorMessage(editorId, text);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send message');
      setSending(false);
    }
  };

  const handleSave = async () => {
    if (!editorId) return;
    try {
      const { id, path, snapshot } = await saveWorkflowEditor(editorId);
      savedDraftRef.current = JSON.stringify(snapshot?.draft ?? draftRef.current);
      setMessages((m) => [
        ...m,
        {
          id: `sys-${Date.now()}`,
          role: 'system',
          content: `Saved as '${id}'\n${path}`,
          timestamp: new Date().toISOString(),
        },
      ]);
      // Refresh the workflow list so the launcher reflects the new save.
      try {
        const ws = await listWorkflows();
        setWorkflows(ws);
      } catch {
        // non-fatal
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save workflow');
    }
  };

  // Stable callbacks so memoized WorkflowGraphView doesn't re-render on every
  // composer keystroke / streamed token. They read `draft` and `sending` from
  // refs so their identity stays constant as those change.
  const draftRef = useRef(draft);
  const sendingRef = useRef(sending);
  useEffect(() => {
    draftRef.current = draft;
    sendingRef.current = sending;
  }, [draft, sending]);

  const handleClose = useCallback(() => {
    const saved = savedDraftRef.current;
    const changed = liveEditorRef.current !== null && saved !== null && JSON.stringify(draftRef.current) !== saved;
    if (changed && !window.confirm('Close the workflow editor and discard the changes made since the last save?')) return;
    closeEditorSession();
    onClose();
  }, [closeEditorSession, onClose]);

  // A state is not opened while the model is editing: saving the modal's
  // snapshot would overwrite what the model changed meanwhile.
  const handleStateClick = useCallback((stateName: string) => {
    const current = draftRef.current;
    if (!current || sendingRef.current) return;
    const state = current.states.find((s) => s.name === stateName);
    if (state) setEditingState(state);
  }, []);

  /** Resolves once the edit is applied; a rejection keeps the modal open with its reason. */
  const handleStateModalSave = async (updated: StateConfig): Promise<void> => {
    if (!editorId || !editingState) return;
    const result = await applyWorkflowEdit(editorId, 'update_state', {
      name: editingState.name,
      updates: stateUpdates(editingState, updated),
    });
    if (!result.success) throw new Error(result.error ?? 'The editor refused the change');
  };

  const replaceDraftWholesale = async (config: StateGraphConfig) => {
    if (!editorId) return;
    try {
      const { snapshot } = await setWorkflowEditorDraft(editorId, config);
      seedFromSnapshot(snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update draft');
    }
  };

  /**
   * Manual state creation:
   * adds a blank SimpleTask via the same structured-edit route the LLM
   * uses, then opens the property modal on it immediately so the user
   * lands straight in editing. The SSE graph_updated event delivers the
   * canonical config for the graph pane.
   */
  const handleAddState = async () => {
    if (!editorId) return;
    const existing = new Set(draftRef.current?.states.map((s) => s.name) ?? []);
    let name = 'new_state';
    for (let i = 2; existing.has(name); i++) name = `new_state_${i}`;
    const state: StateConfig = {
      type: 'SimpleTask',
      name,
      description: 'New state',
      prompt: '',
      abilities: [],
      transitions: [],
    } as unknown as StateConfig;
    try {
      const result = await applyWorkflowEdit(editorId, 'add_state', {
        state,
        ...(existing.size === 0 ? { setAsInitial: true } : {}),
      });
      if (!result.success) {
        setError(result.error ?? 'Add state failed');
        return;
      }
      setEditingState(state);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add state');
    }
  };

  /**
   * JSON file import and export.
   * Import replaces the active draft wholesale — or, from the start
   * form, spins up a fresh editor session seeded with the file. Export
   * downloads the current draft.
   */
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const handleImportSelected: React.ChangeEventHandler<HTMLInputElement> = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    let config: StateGraphConfig;
    try {
      const parsed = JSON.parse(await file.text()) as StateGraphConfig;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.states)) {
        throw new Error('not a workflow config (missing states[])');
      }
      config = parsed;
    } catch (err) {
      setError(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (editorId) {
      if (!window.confirm(`Replace the current draft with '${config.name ?? file.name}'?`)) return;
      await replaceDraftWholesale(config);
      return;
    }
    // From the start form: create a session, then seed it with the file.
    if (!selectedConnectionId) {
      setError('Select a connection first');
      return;
    }
    setBootstrapping(true);
    try {
      const result = await createWorkflowEditor({
        connectionId: selectedConnectionId,
        draftName: config.name || file.name.replace(/\.json$/i, ''),
      });
      const { snapshot } = await setWorkflowEditorDraft(result.id, config);
      seedFromSnapshot(snapshot);
      savedDraftRef.current = JSON.stringify(snapshot.draft);
      setEditorId(result.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import workflow');
    } finally {
      setBootstrapping(false);
    }
  };

  const handleExport = () => {
    const current = draftRef.current;
    if (!current) return;
    const blob = new Blob([JSON.stringify(current, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${current.name || 'workflow'}.json`;
    a.click();
    // Revoked later: some engines (WebKit) cancel a download whose URL is revoked in the same tick.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const stateNames = useMemo(() => draft?.states.map((s) => s.name) ?? [], [draft]);
  const allowTrustedExpressions = draft?.allowTrustedExpressions ?? false;

  // The editor is its own modal, so every way out (backdrop, Escape, Close)
  // goes through handleClose.
  const shell = (content: React.ReactNode) => (
    <ModalBackdrop onDismiss={handleClose}>
      <div className="state-editor-modal" role="dialog" aria-modal="true" aria-label="Workflow editor">
        {content}
      </div>
    </ModalBackdrop>
  );

  if (!editorId) {
    return shell(
      <div className={styles.editorRoot}>
        <div className={styles.toolbar}>
          <h2>Workflow Editor</h2>
          <button className={styles.toolbarButton} onClick={handleClose}>Close</button>
        </div>
        {error && <div className={styles.errorBanner}>{error}</div>}
        <div style={{ padding: 20, maxWidth: 480 }}>
          <div className={styles.field}>
            <label htmlFor="workflow-editor-connection">Connection</label>
            <Select
              id="workflow-editor-connection"
              value={selectedConnectionId}
              onChange={setSelectedConnectionId}
              options={connections.map((c) => ({ value: c.id, label: `${c.name} (${c.provider})` }))}
              disabled={bootstrapping}
              emptyLabel="No connections configured"
            />
          </div>
          <div className={styles.field}>
            <label>Start from existing workflow (optional)</label>
            <Select
              value={baseWorkflowId}
              onChange={setBaseWorkflowId}
              options={[
                { value: '', label: '— new draft —' },
                ...workflows.map((w) => ({ value: w.id, label: `${w.config.name} (${w.id})` })),
              ]}
              disabled={bootstrapping}
            />
          </div>
          {!baseWorkflowId && (
            <div className={styles.field}>
              <label>Draft name</label>
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                disabled={bootstrapping}
              />
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              className={`${styles.toolbarButton} ${styles.toolbarPrimary}`}
              onClick={handleStart}
              disabled={bootstrapping || !selectedConnectionId}
            >
              {bootstrapping ? 'Starting…' : 'Start editing'}
            </button>
            <button
              className={styles.toolbarButton}
              onClick={() => importInputRef.current?.click()}
              disabled={bootstrapping || !selectedConnectionId}
              title="Start from a workflow JSON file on disk"
            >
              Import JSON…
            </button>
          </div>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={handleImportSelected}
          />
        </div>
      </div>
    );
  }

  return shell(
    <div className={styles.editorRoot}>
      <div className={styles.toolbar}>
        <h2>{draft?.name ?? 'Workflow'}</h2>
        <ActionButton
          plain
          icon={<Add fontSize="small" />}
          label="+ Add State"
          className={styles.toolbarButton}
          onClick={handleAddState}
          disabled={sending}
          tip="Add a blank state to the graph and open its property editor"
        />
        <ActionButton
          plain
          icon={<FileUpload fontSize="small" />}
          label="Import"
          className={styles.toolbarButton}
          onClick={() => importInputRef.current?.click()}
          disabled={sending}
          tip="Replace the draft with a workflow JSON file from disk"
        />
        <ActionButton
          plain
          icon={<Download fontSize="small" />}
          label="Export"
          className={styles.toolbarButton}
          onClick={handleExport}
          tip="Download the current draft as JSON"
        />
        <input
          ref={importInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={handleImportSelected}
        />
        <button
          className={styles.toolbarButton}
          onClick={handleSave}
          disabled={!validation.isValid || sending}
          title={
            sending
              ? 'Save disabled — the model is still responding (auto-validation may run another round).'
              : validation.isValid
                ? 'Persist the draft to ~/.synagent/workflows/'
                : `Save disabled — fix the validation issues below first:\n${validation.issues.join('\n')}`
          }
        >
          {sending
            ? 'Save (waiting for model)'
            : validation.isValid
              ? 'Save'
              : 'Save (disabled)'}
        </button>
        <ActionButton
          plain
          icon={<PlayArrow fontSize="small" />}
          label="Test Run"
          className={styles.toolbarButton}
          onClick={() => setShowTestRun(true)}
          disabled={!validation.isValid || sending}
          tip={
            sending
              ? 'Test Run disabled — the model is still responding.'
              : validation.isValid
                ? 'Run the draft against sample params'
                : 'Test Run disabled — fix the validation issues below first'
          }
        />
        <ActionButton
          plain
          icon={<Psychology fontSize="small" />}
          label={showReasoning ? 'Hide Reasoning' : 'Show Reasoning'}
          on={showReasoning}
          className={styles.toolbarButton}
          onClick={() => setShowReasoning(!showReasoning)}
          tip={showReasoning
            ? 'Hide model reasoning content (the thinking indicator stays visible)'
            : 'Show model reasoning content'}
        />
        <button className={styles.toolbarButton} onClick={handleClose}>Close</button>
      </div>
      {error && <div className={styles.errorBanner}>{error}</div>}
      {!validation.isValid && validation.issues.length > 0 && (
        <div className={styles.validationBanner}>
          <strong>Save and Test Run are disabled until these are resolved:</strong>
          <ul>
            {validation.issues.slice(0, 5).map((issue, i) => (
              <li key={i}>{issue}</li>
            ))}
            {validation.issues.length > 5 && <li>… and {validation.issues.length - 5} more</li>}
          </ul>
        </div>
      )}
      <div className={styles.body}>
        <div className={styles.chatPane}>
          <div className={styles.messages}>
            {messages.map((msg) => {
              if (msg.role === 'assistant') {
                // Assistant turns render through the shared Message
                // component so the reasoning indicator + hide toggle
                // behave identically to the chat surface.
                if (!msg.content && !msg.thinking && !msg.streaming) return null;
                return (
                  <div
                    key={msg.id}
                    className={`${styles.messageRow} ${styles.messageAssistant}`}
                  >
                    <Message
                      type="agent"
                      hideReasoning={!showReasoning}
                      streaming={msg.streaming}
                      text={
                        {
                          content: msg.content,
                          reasoningText: msg.thinking,
                        } as unknown as import('@syndatis-agent/core/classes/LLMExecutor').Response
                      }
                    />
                  </div>
                );
              }
              return (
                <div
                  key={msg.id}
                  className={`${styles.messageRow} ${
                    msg.role === 'user'
                      ? styles.messageUser
                      : msg.role === 'error'
                      ? styles.messageError
                      : styles.messageSystem
                  }`}
                >
                  {msg.content}
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
          <div className={styles.composer}>
            <textarea
              value={composerValue}
              onChange={(e) => setComposerValue(e.target.value)}
              placeholder="Describe the change you want…"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSendMessage();
                }
              }}
              disabled={sending}
            />
            <button
              className={`${styles.toolbarButton} ${styles.toolbarPrimary}`}
              onClick={handleSendMessage}
              disabled={sending || !composerValue.trim()}
            >
              {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </div>
        <div className={styles.graphPane}>
          <div className={styles.graphContainer}>
            <WorkflowGraphView
              config={draft}
              currentState={null}
              visitedStates={EMPTY_VISITED_STATES}
              onStateClick={handleStateClick}
            />
          </div>
        </div>
      </div>

      {editingState && (
        <WorkflowStateModal
          onClose={() => setEditingState(null)}
          onSave={handleStateModalSave}
          initialData={editingState}
          existingStates={stateNames}
          allowTrustedExpressions={allowTrustedExpressions}
        />
      )}

      {showTestRun && draft && editorId && (
        <TestRunModal
          editorId={editorId}
          draft={draft}
          connections={connections}
          editorConnectionId={selectedConnectionId}
          onClose={() => setShowTestRun(false)}
          onLaunched={(sessionId) => {
            setTestRunSessionId(sessionId);
            setShowTestRun(false);
          }}
        />
      )}

      {testRunSessionId && (
        // No dismissal on the backdrop: the run goes on, and this view is the only way back to it.
        <ModalBackdrop className={styles.modal}>
          <div className={styles.modalCard} style={{ width: '80vw', height: '80vh', display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h3 style={{ flex: 1 }}>Test Run</h3>
              <button className={styles.toolbarButton} onClick={() => setTestRunSessionId(null)}>
                Close
              </button>
            </div>
            <div style={{ flex: 1, minHeight: 0 }}>
              <AgentSessionView
                key={testRunSessionId}
                sessionId={testRunSessionId}
                onClosed={() => setTestRunSessionId(null)}
              />
            </div>
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
};

interface TestRunModalProps {
  editorId: string;
  draft: StateGraphConfig;
  connections: ConnectionConfig[];
  editorConnectionId: string;
  onClose: () => void;
  onLaunched: (sessionId: string) => void;
}

interface TestRunField extends WorkflowParameter {
  /** True when this field came from the legacy template-extraction path. */
  inferred: boolean;
}

const defaultPlaceholder = (p: WorkflowParameter): string =>
  p.type === 'object' || p.type === 'array' ? `JSON ${p.type}` : `value for ${p.name}`;

/**
 * Pick the best source for the test-run form's input fields:
 *   1. If `draft.inputParameters` is declared and non-empty, use that
 *      (the workflow's explicit external contract).
 *   2. Otherwise fall back to grepping every prompt for `${...}` refs —
 *      the legacy heuristic. This is fuzzy (it misses params used only
 *      in tool args / providers and over-collects working variables) but
 *      it keeps existing un-annotated workflows runnable.
 */
function buildTestRunFields(draft: StateGraphConfig): TestRunField[] {
  const declared = (draft.inputParameters ?? []).filter((p) => p && typeof p.name === 'string');
  if (declared.length > 0) {
    return declared.map((p) => ({ ...p, placeholder: p.placeholder ?? defaultPlaceholder(p), inferred: false }));
  }
  return extractParamNames(draft).map((name) => ({
    name,
    type: 'string' as const,
    placeholder: `value for ${name}`,
    inferred: true,
  }));
}

const TestRunModal: React.FC<TestRunModalProps> = ({
  editorId,
  draft,
  connections,
  editorConnectionId,
  onClose,
  onLaunched,
}) => {
  const fields = useMemo(() => buildTestRunFields(draft), [draft]);
  const allInferred = fields.length > 0 && fields.every((f) => f.inferred);
  const [paramValues, setParamValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      fields.map((f) => [
        f.name,
        f.defaultValue !== undefined && f.defaultValue !== null
          ? String(f.defaultValue)
          : f.type === 'boolean'
            ? 'false'
            : '',
      ]),
    ),
  );
  const [runConnectionId, setRunConnectionId] = useState(editorConnectionId);
  const [execution, setExecution] = useState<ExecutionSettings>({});
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const handleLaunch = async () => {
    setSubmitting(true);
    setErrMsg(null);
    try {
      const missing = missingWorkflowParams(fields, paramValues);
      if (missing.length > 0) {
        throw new Error(`Required parameter(s) missing: ${missing.map((f) => f.name).join(', ')}`);
      }
      // The launchers' coercion: a value that is not its type is refused with the parameter's name.
      const params = coerceWorkflowParams(fields, paramValues);
      const { sessionId } = await testRunWorkflowEditor(editorId, {
        params,
        connectionId: runConnectionId || undefined,
        ...execution,
      });
      onLaunched(sessionId);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Failed to launch test run');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalBackdrop className={styles.modal} onDismiss={onClose} disabled={submitting}>
      <div className={styles.modalCard}>
        <h3>Test Run</h3>
        <ExecutionSelector executor="syndatis" settings={execution} onChange={setExecution} connections={connections} connectionId={runConnectionId} onConnectionChange={setRunConnectionId} disabled={submitting} nativeReason="State-machine workflows run on the Syndatis executor. These settings apply to the default workflow model; explicitly configured role connections keep their own models." />
        {fields.length > 0 && (
          <div className={styles.field}>
            <label>
              {allInferred ? 'Sample parameters (inferred from prompts)' : 'Input parameters'}
            </label>
            {allInferred && (
              <div className={styles.typeHint} style={{ marginBottom: 8 }}>
                No `inputParameters` declared on the workflow — fields below were guessed by
                scanning prompts for `${'${...}'}` references. Declare an explicit
                <code> inputParameters</code> array on the workflow to control exactly what
                callers must supply.
              </div>
            )}
            <div className={styles.kvList}>
              {fields.map((f) => (
                <div key={f.name} className={styles.kvRow}>
                  <input
                    value={`${f.label ?? f.name}${f.required ? ' *' : ''}${f.type !== 'string' ? ` :${f.type}` : ''}`}
                    readOnly
                    style={{ width: 200 }}
                    title={f.description ?? f.name}
                  />
                  <WorkflowParamInput
                    param={f}
                    value={paramValues[f.name] ?? ''}
                    onChange={(v) => setParamValues((p) => ({ ...p, [f.name]: v }))}
                    connections={connections}
                    disabled={submitting}
                  />
                </div>
              ))}
            </div>
          </div>
        )}
        {errMsg && <div className={styles.errorBanner}>{errMsg}</div>}
        <div className={styles.modalActions}>
          <button className={styles.toolbarButton} onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            className={`${styles.toolbarButton} ${styles.toolbarPrimary}`}
            onClick={handleLaunch}
            disabled={submitting}
          >
            {submitting ? 'Launching…' : 'Launch'}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};

export default WorkflowEditor;
