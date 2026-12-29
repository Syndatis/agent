/**
 * Session panel UI.
 *
 * Rendering is incremental and keyed by entry id: each transcript entry owns
 * one DOM node whose HTML is recomputed only when that entry changes. A full
 * re-render per token delta would be both janky and, on a long run, slow.
 */
import { serverLinkPath } from '@syndatis-agent/api-client';
import {
  applyEvent,
  concurrentSubagentRuns,
  describeToolCall,
  dismissNotice,
  isGroupVisible,
  projectRun,
  stepMeter,
  initialState,
  pushOptimisticUser,
  removeOptimisticUser,
  seedFromSnapshot,
  visibleEntries,
  type Entry,
  type Segment,
  type SessionAttachment,
  type SessionEventLike,
  type SessionSnapshotLike,
  type ToolCallEntry,
  type ViewState,
  sessionKindLabel,
  todoCallList,
  todoTitlesByList,
  type DeliveryMode,
  type TodoSyncState,
} from '@syndatis-agent/session-view';

import { followupTargetOf, goalStateLabel, reflectionTargetOf } from '../../session-capabilities';
import { escapeHtml, renderMarkdown } from '../markdown';
import { getVsCodeApi } from '../vscode-api';

import { composerFacts, deliveryBadgesHtml, queuedStripHtml, steerToggleTitle } from './composer';
import { openDisclosures, restoreDisclosures, toggleDisclosure } from './disclosures';
import { revealGroup, setAllCollapsed, setGroupCollapsed, setSubtreeCollapsed } from './groups';
import { OUTLINE_ROOT_KEY, buildOutlineTree, outlineHtml, outlineKeys, type OutlineNode } from './outline';
import { followupBannerHtml, reflectionBannerHtml, reflectionsLabel } from './reflection';
import { groupLabel, runBodyHtml } from './run-view';
import {
  goalPillLabel,
  headerFacts,
  todoPanelShown,
  wholeFromEvent,
  type SessionMeta,
  type TodoPreference,
  type WholeEvent,
} from './session-header';
import { todoButtonLabel, todoPanelHtml } from './todo-panel';


const vscode = getVsCodeApi();

let state: ViewState = initialState();
/** Last HTML rendered per entry id, so unchanged entries are left alone. */
const rendered = new Map<string, string>();
/** Live group-box element per group key, for nested subagent/workflow boxes. */
const groupBoxes = new Map<string, HTMLElement>();
/** Group keys the user collapsed; persists across renders. */
const collapsedGroups = new Set<string>();
/** Last HTML written into each box header, so an unchanged header is left alone. */
const renderedHeaders = new WeakMap<HTMLElement, string>();
let frame: number | undefined;

/**
 * Auto-scroll to new content. Off once the user picks something in the
 * outline (they went to look at it; the transcript must not yank them back)
 * or scrolls up; back on when they scroll to the bottom or click Follow.
 */
let follow = true;
/** Scroll events until this time are ours (a programmatic jump), not the user's. */
let ownScrollUntil = 0;
/** The box the user selected in the outline. */
let selectedKey: string | undefined;
/** Outline nodes whose children are folded, in the outline only. */
const outlineFolded = new Set<string>();
/** Persisted webview state: which session, and what the user showed or hid. */
interface PersistedState {
  sessionId?: string;
  outlineShown?: boolean;
  showReasoning?: boolean;
  todoPreference?: TodoPreference;
  legacyDismissed?: string[];
}
function persisted(): PersistedState {
  return vscode.getState<PersistedState>() ?? {};
}
function persist(patch: Partial<PersistedState>): void {
  vscode.setState({ ...persisted(), ...patch });
}
/** The pane follows this alone; a session with no delegations shows a placeholder. */
let outlineShown = persisted().outlineShown ?? true;
let lastOutlineHtml = '';
let lastOutline: OutlineNode[] = [];

/** The snapshot's metadata: connection, external CLI, parent, directory, goal. */
let meta: SessionMeta = {};
/** How many reflection chats were opened on this session. */
let reflectionCount = 0;
let lastReflectionHtml = '';
let lastFollowupHtml = '';
/** Reasoning blocks are drawn (folded) unless the user hid them all. */
let showReasoning = persisted().showReasoning ?? true;

/** The session's TODO lists as the host keeps them. */
let todoState: TodoSyncState | undefined;
let todoPreference: TodoPreference = persisted().todoPreference ?? 'auto';
const todoNotesOpen = new Set<string>();
const todoFolds: Record<string, boolean> = {};
const legacyDismissed = new Set<string>(persisted().legacyDismissed ?? []);
let lastTodoHtml = '';

/**
 * Subagent runs the outline replay left closed, by run id: whether the user
 * opened one, and its steps once read. Kept across re-seeds (entry ids are
 * not, run ids are).
 */
interface RunView {
  open: boolean;
  loading: boolean;
  error?: string;
  state?: ViewState;
  omitted?: number;
}
const runViews = new Map<string, RunView>();
/** Tool results and arguments the outline cut short, read whole, by event seq. */
const wholeEvents = new Map<number, WholeEvent>();
let lastOutputHtml = '';

// ---- shell ----

const root = document.getElementById('root')!;
root.innerHTML = `
  <header class="session-header">
    <div class="header-main">
      <span class="reflection-chip" id="reflectionChip" title="A reflection chat: it reads another session and can nudge it" hidden>Reflection</span>
      <span class="session-title" id="title">Session</span>
      <span class="status-pill" id="status">idle</span>
      <span class="state-chip" id="state" hidden></span>
      <button class="goal-pill" id="goal" hidden></button>
    </div>
    <div class="header-side">
      <span class="usage" id="usage" hidden></span>
      <button class="icon-button" id="resume" title="Resume the workflow from where it stopped" hidden>Resume</button>
      <button class="icon-button" id="reflect" title="Open a chat that reflects on this session: it reads its status and whole history, and can nudge it while it runs" hidden>Reflect</button>
      <button class="icon-button" id="reflections" title="Open a reflection chat on this session, or start a new one" hidden></button>
      <button class="icon-button" id="followup" title="Start a followup chat on a chosen connection with read-only history tools and an optional handoff note" hidden>Followup</button>
      <button class="icon-button" id="todoToggle" title="Show or hide the TODO list this session works from">TODO</button>
      <button class="icon-button" id="reasoningToggle" title="Show or hide the models' reasoning">Reasoning</button>
      <button class="icon-button" id="collapseAll" title="Collapse every subagent and workflow box">Collapse all</button>
      <button class="icon-button" id="expandAll" title="Expand every subagent and workflow box">Expand all</button>
      <button class="icon-button" id="outlineToggle" title="Show or hide the delegation tree">Outline</button>
      <button class="icon-button follow-button" id="follow" title="Auto-scroll is paused; jump to the newest message and follow again" hidden>↓ Follow</button>
      <button class="icon-button" id="detach" title="Open this session in its own editor tab">Detach</button>
      <button class="icon-button" id="compact" title="Compact context" hidden>Compact</button>
      <button class="icon-button danger" id="interrupt" title="Interrupt run" hidden>Stop</button>
      <button class="icon-button" id="actions" title="Goal, connection, model, working directory, files, deliverables and more">Actions…</button>
    </div>
  </header>
  <div class="reflection-banner" id="reflectionBanner" role="note" hidden></div>
  <div class="followup-banner" id="followupBanner" role="note" hidden></div>
  <div class="banner" id="banner" hidden></div>
  <div class="workspace">
    <aside class="outline" id="outline" hidden>
      <div class="outline-head">
        <span>Outline</span>
        <span class="spacer"></span>
        <button class="group-tool" id="outlineCollapseAll" title="Fold the whole outline">⊟</button>
        <button class="group-tool" id="outlineExpandAll" title="Unfold the whole outline">⊞</button>
      </div>
      <div class="outline-tree" id="outlineTree"></div>
    </aside>
    <main class="transcript" id="transcript" tabindex="0"></main>
    <aside class="todo" id="todo" aria-label="TODO list" hidden></aside>
  </div>
  <section class="workflow-output" id="output" hidden></section>
  <section class="human-input" id="humanInput" hidden></section>
  <footer class="composer" id="composer" hidden>
    <div class="queued-strip" id="queued" aria-label="Waiting to be delivered" hidden></div>
    <div class="attachment-chips" id="attachmentChips" hidden></div>
    <textarea id="input" rows="1" placeholder="Send a message…"></textarea>
    <div class="composer-buttons">
      <button id="attach" class="attach-button" title="Attach images or audio — or paste / drop them here">📎</button>
      <button id="steer" class="steer-toggle" aria-label="Steer" aria-pressed="false" hidden>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="2" stroke="currentColor" stroke-width="2"/><path d="M12 14v7M10 12H3M14 12h7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      </button>
      <button id="send" class="send-button">Send</button>
    </div>
    <input type="file" id="fileInput" accept="image/*,audio/*" multiple hidden>
  </footer>
`;

const els = {
  title: document.getElementById('title')!,
  status: document.getElementById('status')!,
  state: document.getElementById('state')!,
  usage: document.getElementById('usage')!,
  compact: document.getElementById('compact') as HTMLButtonElement,
  detach: document.getElementById('detach') as HTMLButtonElement,
  interrupt: document.getElementById('interrupt') as HTMLButtonElement,
  goal: document.getElementById('goal') as HTMLButtonElement,
  resume: document.getElementById('resume') as HTMLButtonElement,
  reflect: document.getElementById('reflect') as HTMLButtonElement,
  reflections: document.getElementById('reflections') as HTMLButtonElement,
  followup: document.getElementById('followup') as HTMLButtonElement,
  reflectionChip: document.getElementById('reflectionChip')!,
  reflectionBanner: document.getElementById('reflectionBanner')!,
  followupBanner: document.getElementById('followupBanner')!,
  todoToggle: document.getElementById('todoToggle') as HTMLButtonElement,
  reasoningToggle: document.getElementById('reasoningToggle') as HTMLButtonElement,
  actions: document.getElementById('actions') as HTMLButtonElement,
  todo: document.getElementById('todo')!,
  output: document.getElementById('output')!,
  banner: document.getElementById('banner')!,
  transcript: document.getElementById('transcript')!,
  outline: document.getElementById('outline')!,
  outlineTree: document.getElementById('outlineTree')!,
  outlineToggle: document.getElementById('outlineToggle') as HTMLButtonElement,
  outlineCollapseAll: document.getElementById('outlineCollapseAll') as HTMLButtonElement,
  outlineExpandAll: document.getElementById('outlineExpandAll') as HTMLButtonElement,
  collapseAll: document.getElementById('collapseAll') as HTMLButtonElement,
  expandAll: document.getElementById('expandAll') as HTMLButtonElement,
  follow: document.getElementById('follow') as HTMLButtonElement,
  humanInput: document.getElementById('humanInput')!,
  composer: document.getElementById('composer')!,
  input: document.getElementById('input') as HTMLTextAreaElement,
  send: document.getElementById('send') as HTMLButtonElement,
  steer: document.getElementById('steer') as HTMLButtonElement,
  queued: document.getElementById('queued')!,
  attach: document.getElementById('attach') as HTMLButtonElement,
  fileInput: document.getElementById('fileInput') as HTMLInputElement,
  attachmentChips: document.getElementById('attachmentChips')!,
};

// ---- host messages ----

window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type: string; [k: string]: unknown };
  switch (msg.type) {
    case 'seed': {
      const snapshot = msg.snapshot as SessionSnapshotLike;
      if (persisted().sessionId !== snapshot.id) {
        // Another session in this pane: what was opened or read belongs to the old one.
        runViews.clear();
        wholeEvents.clear();
        todoNotesOpen.clear();
        for (const key of Object.keys(todoFolds)) delete todoFolds[key];
      }
      state = seedFromSnapshot(snapshot);
      meta = (snapshot.metadata ?? {}) as SessionMeta;
      for (const e of (msg.events ?? []) as SessionEventLike[]) {
        state = applyEvent(state, e);
      }
      if (msg.todo) todoState = msg.todo as TodoSyncState;
      reflectionCount = Array.isArray(msg.reflections) ? msg.reflections.length : 0;
      persist({ sessionId: state.sessionId });
      rendered.clear();
      groupBoxes.clear();
      els.transcript.innerHTML = '';
      selectedKey = undefined;
      lastOutlineHtml = '';
      lastTodoHtml = '';
      lastOutputHtml = '';
      scheduleRender();
      return;
    }
    case 'meta': {
      const snapshot = msg.snapshot as SessionSnapshotLike;
      meta = (snapshot.metadata ?? {}) as SessionMeta;
      if (snapshot.title) state.title = snapshot.title;
      scheduleRender();
      return;
    }
    case 'todo': {
      todoState = msg.state as TodoSyncState;
      scheduleRender();
      return;
    }
    case 'reflections': {
      reflectionCount = Array.isArray(msg.reflections) ? msg.reflections.length : 0;
      scheduleRender();
      return;
    }
    case 'run-loaded': {
      const view = runViews.get(String(msg.runId));
      if (!view) return;
      const events = (msg.events ?? []) as Array<{ seq: number; event: SessionEventLike }>;
      view.loading = false;
      view.error = undefined;
      view.state = projectRun(events);
      view.omitted = Number(msg.omitted) || 0;
      scheduleRender();
      return;
    }
    case 'run-failed': {
      const view = runViews.get(String(msg.runId));
      if (!view) return;
      view.loading = false;
      view.error = String(msg.message ?? 'Could not read the run.');
      scheduleRender();
      return;
    }
    case 'event-loaded': {
      wholeEvents.set(Number(msg.seq), wholeFromEvent(msg.event as SessionEventLike));
      scheduleRender();
      return;
    }
    case 'event-failed': {
      wholeEvents.set(Number(msg.seq), { error: String(msg.message ?? 'Could not read it.') });
      scheduleRender();
      return;
    }
    case 'event': {
      state = applyEvent(state, msg.event as SessionEventLike);
      scheduleRender();
      return;
    }
    case 'sent': {
      // Accepted: nothing to give back any more.
      pendingSends.delete(String(msg.sendId ?? ''));
      return;
    }
    case 'action-failed': {
      state.sending = false;
      if (msg.action === 'send') restoreFailedSend(String(msg.sendId ?? ''));
      // A failed answer: the question is still open, so the form comes back.
      if (msg.action === 'input' && !state.awaitingInput && lastAnswered) state.awaitingInput = lastAnswered;
      scheduleRender();
      return;
    }
    case 'fatal': {
      state.fatal = String(msg.message ?? '');
      scheduleRender();
      return;
    }
  }
});

// ---- input handling ----

els.input.addEventListener('input', autoGrow);
els.input.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitMessage();
  }
});
els.send.addEventListener('click', submitMessage);
els.steer.addEventListener('click', () => {
  deliveryMode = deliveryMode === 'steer' ? 'queue' : 'steer';
  renderComposer();
});
els.queued.addEventListener('click', (e: MouseEvent) => {
  const cancel = (e.target as HTMLElement).closest('[data-queued-cancel]') as HTMLElement | null;
  // The strip loses the message when `message_unqueued` arrives.
  if (cancel) vscode.postMessage({ type: 'cancel-queued', id: cancel.dataset.queuedCancel });
});
els.attach.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  addFiles(els.fileInput.files);
  // Reset so picking the same file again still fires a change event.
  els.fileInput.value = '';
});
els.input.addEventListener('paste', (e: ClipboardEvent) => {
  const files = Array.from(e.clipboardData?.items ?? [])
    .filter((item) => item.kind === 'file' && ATTACHMENT_MIME.test(item.type))
    .map((item) => item.getAsFile())
    .filter((f): f is File => f !== null);
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});
// Without preventDefault on dragover the webview refuses the drop outright.
els.composer.addEventListener('dragover', (e: DragEvent) => {
  e.preventDefault();
});
els.composer.addEventListener('drop', (e: DragEvent) => {
  e.preventDefault();
  addFiles(e.dataTransfer?.files ?? null);
});
els.interrupt.addEventListener('click', () => vscode.postMessage({ type: 'interrupt' }));
els.compact.addEventListener('click', () => vscode.postMessage({ type: 'compact' }));
els.detach.addEventListener('click', () => vscode.postMessage({ type: 'detach' }));

/** Ask the host to run one of the session's commands; it checks the id against its own list. */
function runCommand(command: string): void {
  vscode.postMessage({ type: 'command', command, goal: headerFacts(state, meta).goal });
}
els.goal.addEventListener('click', () => runCommand('syndatis.session.goal'));
els.resume.addEventListener('click', () => runCommand('syndatis.session.resume'));
els.reflect.addEventListener('click', () => runCommand('syndatis.session.reflect'));
els.reflections.addEventListener('click', () => runCommand('syndatis.session.reflect'));
els.followup.addEventListener('click', () => runCommand('syndatis.session.followup'));
const handleSessionLinkClick = (e: MouseEvent) => {
  const link = (e.target as HTMLElement).closest('[data-open-session]') as HTMLElement | null;
  if (!link) return;
  e.preventDefault();
  vscode.postMessage({ type: 'open-session', id: link.dataset.openSession });
};
els.reflectionBanner.addEventListener('click', handleSessionLinkClick);
els.followupBanner.addEventListener('click', handleSessionLinkClick);
els.actions.addEventListener('click', () => runCommand('syndatis.session.actions'));
els.reasoningToggle.addEventListener('click', () => {
  showReasoning = !showReasoning;
  persist({ showReasoning });
  renderToggles();
});
els.todoToggle.addEventListener('click', () => {
  todoPreference = els.todo.hasAttribute('hidden') ? 'open' : 'hidden';
  persist({ todoPreference });
  renderTodo();
});

els.todo.addEventListener('click', (e: MouseEvent) => {
  const target = e.target as HTMLElement;
  const notes = target.closest('[data-todo-notes]') as HTMLElement | null;
  if (notes) {
    const id = notes.dataset.todoNotes ?? '';
    if (todoNotesOpen.has(id)) todoNotesOpen.delete(id);
    else todoNotesOpen.add(id);
    renderTodo();
    return;
  }
  const fold = target.closest('[data-todo-fold]') as HTMLElement | null;
  if (fold) {
    // Expanded now means folded next.
    todoFolds[fold.dataset.todoFold ?? ''] = fold.getAttribute('aria-expanded') === 'true';
    renderTodo();
    return;
  }
  const scope = target.closest('[data-todo-scope]') as HTMLElement | null;
  if (scope) {
    vscode.postMessage({ type: 'todo-select', scope: scope.dataset.todoScope });
    return;
  }
  const act = target.closest('[data-todo-act]') as HTMLElement | null;
  if (!act) return;
  switch (act.dataset.todoAct) {
    case 'refresh':
      vscode.postMessage({ type: 'todo-refresh' });
      return;
    case 'hide':
      todoPreference = 'hidden';
      persist({ todoPreference });
      renderTodo();
      return;
    case 'dismiss-legacy':
      legacyDismissed.add(act.dataset.path ?? '');
      persist({ legacyDismissed: [...legacyDismissed] });
      renderTodo();
      return;
  }
});

els.output.addEventListener('click', (e: MouseEvent) => {
  if (!(e.target as HTMLElement).closest('[data-output-copy]')) return;
  // The button sits in the summary; copying must not also fold the output.
  e.preventDefault();
  vscode.postMessage({ type: 'copy', text: state.workflowOutput ?? '' });
});
// `auto` keeps the TODO pane off a narrow pane, so a resize can change whether it shows.
window.addEventListener('resize', () => renderTodo());

els.collapseAll.addEventListener('click', () => {
  setAllCollapsed(els.transcript, true, collapsedGroups);
  refreshGroupHeaders();
});
els.expandAll.addEventListener('click', () => {
  setAllCollapsed(els.transcript, false, collapsedGroups);
  refreshGroupHeaders();
});
els.outlineToggle.addEventListener('click', () => {
  outlineShown = !outlineShown;
  vscode.setState({ ...persisted(), outlineShown });
  renderOutline();
});
els.outlineCollapseAll.addEventListener('click', () => {
  for (const key of outlineKeys(lastOutline)) outlineFolded.add(key);
  renderOutline();
});
els.outlineExpandAll.addEventListener('click', () => {
  outlineFolded.clear();
  renderOutline();
});
els.follow.addEventListener('click', () => {
  follow = true;
  scrollOwn(() => { els.transcript.scrollTop = els.transcript.scrollHeight; });
  renderFollow();
});
els.transcript.addEventListener('scroll', () => {
  // A jump we made ourselves says nothing about what the user wants.
  if (Date.now() < ownScrollUntil) return;
  const atBottom = isScrolledToBottom();
  if (atBottom !== follow) {
    follow = atBottom;
    renderFollow();
  }
});

els.outlineTree.addEventListener('click', (e: MouseEvent) => {
  const target = e.target as HTMLElement;
  const caret = target.closest('.outline-caret[data-fold]') as HTMLElement | null;
  if (caret) {
    const key = caret.dataset.fold ?? '';
    if (outlineFolded.has(key)) outlineFolded.delete(key);
    else outlineFolded.add(key);
    renderOutline();
    return;
  }
  const row = target.closest('.outline-row') as HTMLElement | null;
  if (row?.dataset.key) selectGroup(row.dataset.key);
});

els.banner.addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest('.banner-dismiss')) return;
  // Remember the exact text so the same problem stays hidden, but a different
  // one still surfaces.
  state.bannerDismissed = state.fatal ?? state.error;
  scheduleRender();
});

els.transcript.addEventListener('click', (e: MouseEvent) => {
  const target = e.target as HTMLElement;

  // A deliverable or artifact link names the server's own address, which
  // the browser running this webview may not reach (code-server on another
  // machine); the extension opens it on the address it uses.
  const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
  const href = anchor?.getAttribute('href') ?? '';
  if (anchor && serverLinkPath(href) !== null) {
    e.preventDefault();
    vscode.postMessage({ type: 'open-server-link', url: href });
    return;
  }

  const copy = target.closest('.copy-code') as HTMLElement | null;
  if (copy) {
    vscode.postMessage({ type: 'copy', text: decodeURIComponent(copy.dataset.code ?? '') });
    return;
  }

  const dismiss = target.closest('.notice-dismiss') as HTMLElement | null;
  if (dismiss) {
    dismissNotice(state, dismiss.dataset.dismiss ?? '');
    scheduleRender();
    return;
  }

  const runToggle = target.closest('[data-run]') as HTMLElement | null;
  if (runToggle) {
    toggleRun(runToggle);
    return;
  }

  const whole = target.closest('[data-whole]') as HTMLElement | null;
  if (whole) {
    const seq = Number(whole.dataset.whole);
    if (Number.isInteger(seq) && !wholeEvents.get(seq)?.loading) {
      wholeEvents.set(seq, { loading: true });
      vscode.postMessage({ type: 'load-event', seq });
      scheduleRender();
    }
    return;
  }

  const groupTool = target.closest('.group-tool') as HTMLElement | null;
  if (groupTool) {
    const box = groupTool.closest('.group') as HTMLElement | null;
    if (box) {
      setSubtreeCollapsed(box, groupTool.dataset.act === 'collapse', collapsedGroups);
      refreshGroupHeaders();
    }
    return;
  }

  const groupHeader = target.closest('.group-header') as HTMLElement | null;
  if (groupHeader) {
    const box = groupHeader.parentElement as HTMLElement | null;
    if (box) {
      setGroupCollapsed(box, !box.classList.contains('collapsed'), collapsedGroups);
      refreshGroupHeaders();
    }
    return;
  }

  const toggle = target.closest('.disclosure') as HTMLElement | null;
  if (toggle) toggleDisclosure(toggle);
});

/**
 * Jump the transcript to a box picked in the outline. The user went there to
 * read, so auto-scroll is switched off until they come back to the bottom.
 */
function selectGroup(key: string): void {
  if (selectedKey && selectedKey !== key) groupBoxes.get(selectedKey)?.classList.remove('selected');
  if (key === OUTLINE_ROOT_KEY) {
    // The main agent: its transcript starts at the top.
    selectedKey = key;
    follow = false;
    scrollOwn(() => { els.transcript.scrollTop = 0; });
    renderFollow();
    renderOutline();
    return;
  }
  const box = groupBoxes.get(key);
  if (!box || !box.isConnected) return;
  selectedKey = key;
  box.classList.add('selected');
  revealGroup(box, collapsedGroups);
  refreshGroupHeaders();
  follow = false;
  scrollOwn(() => box.scrollIntoView({ block: 'start' }));
  renderFollow();
  renderOutline();
}

/** Open or close a run the outline replay left closed; its steps are read the first time. */
function toggleRun(button: HTMLElement): void {
  const runId = button.dataset.run ?? '';
  if (!runId) return;
  const view = runViews.get(runId) ?? { open: false, loading: false };
  view.open = !view.open;
  runViews.set(runId, view);
  if (view.open && !view.state && !view.loading) {
    view.loading = true;
    view.error = undefined;
    vscode.postMessage({ type: 'load-run', runId, from: Number(button.dataset.from), to: Number(button.dataset.to) });
  }
  scheduleRender();
}

/** Run a programmatic scroll without it being read as the user's. */
function scrollOwn(jump: () => void): void {
  ownScrollUntil = Date.now() + 400;
  jump();
}

// ---- attachments ----

/** The server accepts images and audio only; anything else is not staged. */
const ATTACHMENT_MIME = /^(image|audio)\//;
/** The server caps a message at 10 files; enforce it here so the user sees why. */
const MAX_ATTACHMENTS = 10;

/** Files staged for the next message, in the wire's {data, mimeType, name?} shape. */
let pendingAttachments: SessionAttachment[] = [];
/** How a message to a busy chat goes: queued by default, steered for one message when switched. */
let deliveryMode: DeliveryMode = 'queue';
let lastQueuedHtml = '';
/** A transient note about the last rejected batch (cap exceeded, unreadable file). */
let attachNote: string | undefined;
let attachNoteTimer: number | undefined;

function showAttachNote(text: string): void {
  attachNote = text;
  if (attachNoteTimer !== undefined) clearTimeout(attachNoteTimer);
  attachNoteTimer = window.setTimeout(() => {
    attachNoteTimer = undefined;
    attachNote = undefined;
    renderAttachmentChips();
  }, 4000);
  renderAttachmentChips();
}

/**
 * Stage picked / pasted / dropped files. Each is read as a data URL and the
 * `data:<mime>;base64,` prefix stripped — the wire wants raw base64.
 */
function addFiles(files: FileList | File[] | null): void {
  if (!files) return;
  const accepted: File[] = [];
  for (const file of Array.from(files)) {
    if (!ATTACHMENT_MIME.test(file.type)) continue;
    if (pendingAttachments.length + accepted.length >= MAX_ATTACHMENTS) {
      showAttachNote(`Up to ${MAX_ATTACHMENTS} attachments per message.`);
      break;
    }
    accepted.push(file);
  }
  for (const file of accepted) {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      const url = String(reader.result ?? '');
      const comma = url.indexOf(',');
      pendingAttachments.push({
        data: comma >= 0 ? url.slice(comma + 1) : url,
        mimeType: file.type,
        name: file.name,
      });
      renderAttachmentChips();
    });
    reader.addEventListener('error', () => showAttachNote(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  }
}

function attachmentChipHtml(a: SessionAttachment, index: number): string {
  const remove = `<button class="chip-remove" data-attach-remove="${index}" title="Remove" aria-label="Remove attachment">✕</button>`;
  return a.mimeType.startsWith('image/')
    ? `<span class="attachment-chip"><img class="chip-thumb" src="data:${a.mimeType};base64,${a.data}" alt="${escapeHtml(a.name ?? 'attached image')}">${remove}</span>`
    : `<span class="attachment-chip"><span class="chip-name">${escapeHtml(a.name ?? a.mimeType)}</span>${remove}</span>`;
}

function renderAttachmentChips(): void {
  const note = attachNote ? `<span class="attachment-note">${escapeHtml(attachNote)}</span>` : '';
  els.attachmentChips.innerHTML = pendingAttachments.map(attachmentChipHtml).join('') + note;
  toggle(els.attachmentChips, pendingAttachments.length > 0 || attachNote !== undefined);
  // Files change how a message to a busy chat can go.
  renderComposer();
}

els.attachmentChips.addEventListener('click', (e: MouseEvent) => {
  const btn = (e.target as HTMLElement).closest('button[data-attach-remove]');
  if (!btn) return;
  const index = Number(btn.getAttribute('data-attach-remove'));
  if (Number.isInteger(index) && index >= 0 && index < pendingAttachments.length) {
    pendingAttachments.splice(index, 1);
    renderAttachmentChips();
  }
});

/** A message sent and not yet accepted: what to put back in the composer if the send fails. */
interface PendingSend {
  content: string;
  attachments: SessionAttachment[];
  /** The echoed transcript entry, when the message was echoed. */
  entryId?: string;
}
const pendingSends = new Map<string, PendingSend>();
let sendCounter = 0;

function submitMessage(): void {
  const content = els.input.value.trim();
  const facts = composerFacts(state, deliveryMode, pendingAttachments.length > 0);
  // An attachment-only message is legal: empty text with files attached.
  if ((!content && pendingAttachments.length === 0) || facts.locked) return;
  els.input.value = '';
  autoGrow();
  const attachments = pendingAttachments;
  pendingAttachments = [];
  attachNote = undefined;
  renderAttachmentChips();
  const sendId = `send-${++sendCounter}`;
  const pending: PendingSend = { content, attachments };
  if (facts.steerable) {
    // A busy chat holds the message (the strip above shows it) until it is
    // delivered: no echo. Steering is for one message; the next is queued.
    if (facts.delivery === 'steer') deliveryMode = 'queue';
  } else {
    const images = attachments.filter((a) => a.mimeType.startsWith('image/'));
    const audio = attachments.filter((a) => a.mimeType.startsWith('audio/'));
    pending.entryId = pushOptimisticUser(state, content, { images, audio });
  }
  pendingSends.set(sendId, pending);
  // A chat that turned busy before this pane heard of it queues the message rather than refusing it.
  vscode.postMessage({ type: 'send', sendId, content, attachments, ...(facts.delivery ? { delivery: facts.delivery } : {}) });
  scheduleRender();
}

/**
 * The server refused a message: take its echo out of the transcript and put
 * its text and files back in the composer, ahead of anything typed since.
 */
function restoreFailedSend(sendId: string): void {
  const pending = pendingSends.get(sendId);
  if (!pending) return;
  pendingSends.delete(sendId);
  if (pending.entryId) removeOptimisticUser(state, pending.entryId);
  const typed = els.input.value;
  els.input.value = typed.trim() ? `${pending.content}\n${typed}` : pending.content;
  autoGrow();
  if (pending.attachments.length) {
    pendingAttachments = [...pending.attachments, ...pendingAttachments].slice(0, MAX_ATTACHMENTS);
    renderAttachmentChips();
  }
}

function autoGrow(): void {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 220)}px`;
}

// ---- rendering ----

function scheduleRender(): void {
  if (frame !== undefined) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    render();
  });
}

function render(): void {
  const pinned = follow && isScrolledToBottom();

  renderHeader();
  renderToggles();
  renderBanner();
  renderTranscript();
  renderOutline();
  renderTodo();
  renderOutput();
  renderFollow();
  renderHumanInput();
  renderComposer();

  if (pinned) scrollOwn(() => { els.transcript.scrollTop = els.transcript.scrollHeight; });
}

function renderFollow(): void {
  toggle(els.follow, !follow);
}

/** The delegation tree, rebuilt from the boxes; skipped when nothing changed. */
function renderOutline(): void {
  lastOutline = buildOutlineTree(
    els.transcript,
    {
      labelOf: (key) => groupLabel(state, key),
      tallyOf: (box) => box.querySelector(':scope > .group-header .group-meter, :scope > .group-header .group-count')?.textContent ?? '',
    },
    {
      label: state.title || describeSession(),
      tally: String(els.transcript.querySelectorAll(':scope > .entry, :scope > .group').length),
    },
  );
  toggle(els.outline, outlineShown);
  els.outlineToggle.classList.toggle('active', outlineShown);
  if (!outlineShown) return;
  const html = outlineHtml(lastOutline, { folded: outlineFolded, selected: selectedKey });
  if (html !== lastOutlineHtml) {
    lastOutlineHtml = html;
    els.outlineTree.innerHTML = html;
  }
}

function renderHeader(): void {
  els.title.textContent = state.title || describeSession();
  els.status.textContent = state.status;
  els.status.className = `status-pill status-${state.status}`;

  if (state.currentState) {
    els.state.textContent = state.currentState;
    els.state.removeAttribute('hidden');
  } else {
    els.state.setAttribute('hidden', '');
  }

  const usage = state.usage;
  if (usage?.totalTokens != null) {
    const pct =
      usage.usagePercent != null
        ? ` · ${Math.round(usage.usagePercent)}%`
        : usage.maxContextSize
          ? ` / ${formatCount(usage.maxContextSize)}`
          : '';
    els.usage.textContent = `${formatCount(usage.totalTokens)} tok${pct}`;
    els.usage.removeAttribute('hidden');
  } else {
    els.usage.setAttribute('hidden', '');
  }

  // A reflection chat names what it reflects on; any other session can be reflected on.
  const reflection = reflectionTargetOf(meta);
  toggle(els.reflectionChip, !!reflection);
  toggle(els.reflectionBanner, !!reflection);
  const bannerHtml = reflection ? reflectionBannerHtml(reflection) : '';
  if (bannerHtml !== lastReflectionHtml) {
    lastReflectionHtml = bannerHtml;
    els.reflectionBanner.innerHTML = bannerHtml;
  }
  toggle(els.reflect, !reflection);
  toggle(els.followup, state.sessionType === 'chat' && !reflection);
  const reflections = reflection ? undefined : reflectionsLabel(reflectionCount);
  toggle(els.reflections, !!reflections);
  if (reflections && els.reflections.textContent !== reflections) els.reflections.textContent = reflections;

  const followup = followupTargetOf(meta);
  toggle(els.followupBanner, !!followup);
  const fBannerHtml = followup ? followupBannerHtml(followup) : '';
  if (fBannerHtml !== lastFollowupHtml) {
    lastFollowupHtml = fBannerHtml;
    els.followupBanner.innerHTML = fBannerHtml;
  }

  const facts = headerFacts(state, meta);
  toggle(els.interrupt, state.status === 'running');
  toggle(els.compact, facts.showCompact);
  toggle(els.resume, facts.showResume);
  toggle(els.goal, facts.showGoal);
  if (facts.showGoal) {
    const label = goalPillLabel(facts.goal);
    if (els.goal.textContent !== label) els.goal.textContent = label;
    const goalState = facts.goal ? goalStateLabel(facts.goal) : 'none';
    els.goal.dataset.state = goalState === 'on hold' ? 'held' : goalState;
    els.goal.title = facts.goal
      ? `${facts.goal.text}${facts.goal.outcome ? `\n\n${facts.goal.outcome}` : ''}`
      : 'Give this chat a goal it keeps working toward';
  }
}

/** The reasoning and TODO buttons, which say what pressing them does. */
function renderToggles(): void {
  document.body.classList.toggle('hide-reasoning', !showReasoning);
  els.reasoningToggle.textContent = showReasoning ? 'Hide reasoning' : 'Show reasoning';
  els.reasoningToggle.classList.toggle('active', showReasoning);
  const label = todoButtonLabel(todoState);
  if (els.todoToggle.textContent !== label) els.todoToggle.textContent = label;
}

/** The TODO pane: drawn only while on screen, and only when its markup changed. */
function renderTodo(): void {
  const shown = todoPanelShown(todoPreference, todoState, window.innerWidth < 560);
  toggle(els.todo, shown);
  els.todoToggle.classList.toggle('active', shown);
  if (!shown) return;
  const html = todoPanelHtml(todoState, { notesOpen: todoNotesOpen, folds: todoFolds, legacyDismissed });
  if (html !== lastTodoHtml) {
    lastTodoHtml = html;
    els.todo.innerHTML = html;
  }
}

/** A workflow's final output (its End state's outputParams), under the transcript. */
function renderOutput(): void {
  const output = state.workflowOutput;
  toggle(els.output, !!output);
  if (!output) return;
  const html =
    `<details open><summary>Output<button class="group-tool" data-output-copy title="Copy the output">Copy</button></summary>` +
    `<div class="output-body">${renderMarkdown(output)}</div></details>`;
  if (html !== lastOutputHtml) {
    lastOutputHtml = html;
    els.output.innerHTML = html;
  }
}

function renderBanner(): void {
  // A dropped SSE stream is deliberately NOT surfaced here (the host just logs
  // it): it says nothing actionable — the session is untouched and always
  // resumable — and, with no "recovered" counterpart, the bar only ever stuck
  // around as noise. Genuine problems (can't connect / can't load) still show
  // via `fatal`, and real run errors via `error`.
  const message = state.fatal ?? state.error;
  if (!message) {
    // Reset the dismissal when the banner clears, so a later, unrelated problem
    // is shown again rather than silently suppressed.
    state.bannerDismissed = undefined;
    els.banner.setAttribute('hidden', '');
    return;
  }
  if (message === state.bannerDismissed) {
    els.banner.setAttribute('hidden', '');
    return;
  }
  els.banner.className = 'banner error';
  els.banner.innerHTML =
    `<span class="banner-text">${escapeHtml(message)}</span>` +
    `<button class="banner-dismiss" title="Dismiss" aria-label="Dismiss">✕</button>`;
  els.banner.removeAttribute('hidden');
}

function renderTranscript(): void {
  const live = new Set<string>();
  const entries = visibleEntries(state);

  // The empty-state placeholder must never linger above real entries. Remove
  // just the node (rather than wiping the transcript), so already-rendered
  // entries are left untouched — which also self-heals a render where the
  // placeholder and entries wrongly ended up coexisting.
  if (entries.length > 0) els.transcript.querySelector('.empty')?.remove();

  for (const entry of entries) {
    live.add(entry.id);
    let node = document.getElementById(`entry-${entry.id}`);
    if (!node) {
      node = document.createElement('div');
      node.id = `entry-${entry.id}`;
      node.className = `entry entry-${entry.kind}`;
      // Nest the entry inside its group boxes (subagent → workflow role); a
      // root entry (no path) goes straight into the transcript. A new entry
      // is the newest thing that happened, so its boxes move to the end.
      ensureGroupBody((entry as { path?: string[] }).path ?? [], true).appendChild(node);
    } else {
      // An entry re-filed by the model (its path changed) follows its path.
      const body = ensureGroupBody((entry as { path?: string[] }).path ?? [], false);
      if (node.parentElement !== body) body.appendChild(node);
    }
    const html = entryHtml(entry);
    if (rendered.get(entry.id) !== html) {
      rendered.set(entry.id, html);
      // Replacing the markup would close whatever the user had opened — the
      // reasoning of a streaming reply snapped shut on every token. Carry the
      // open disclosures across.
      const open = openDisclosures(node);
      node.innerHTML = html;
      restoreDisclosures(node, open);
    }
  }

  for (const id of [...rendered.keys()]) {
    if (live.has(id)) continue;
    rendered.delete(id);
    document.getElementById(`entry-${id}`)?.remove();
  }

  pruneEmptyGroups();
  refreshGroupHeaders();

  if (entries.length === 0) {
    els.transcript.innerHTML = `<div class="empty">No messages yet.</div>`;
    rendered.clear();
    groupBoxes.clear();
  }
}

/**
 * Resolve (creating as needed) the body element an entry with `path` nests in.
 * A state's box is created the first time the state is seen and every later
 * visit folds into it as an iteration. That keeps a 49-source sweep to one
 * box — but a loop's boxes then take turns being the active one, and plain
 * append would put the newest work above boxes created later. So when a NEW
 * entry lands, every box on its path is moved to the end of its parent: the
 * order of boxes is the order of their latest activity, and what just
 * happened is always at the bottom.
 */
function ensureGroupBody(path: string[], bringToEnd: boolean): HTMLElement {
  let parent: HTMLElement = els.transcript;
  // Delegations running side by side all produce work at once; moving each
  // top-level box to the bottom on every entry would shuffle them
  // continuously. They hold their order until only one is left running.
  const sideBySide = concurrentSubagentRuns(state) > 1;
  let depth = 0;
  for (const key of path) {
    // A single-iteration wrapper is chrome with nothing to distinguish it: its
    // contents belong directly under the step. Once the state loops, the model
    // flips it visible and each iteration gets its own box.
    if (!isGroupVisible(state, key)) continue;
    let box = groupBoxes.get(key);
    if (!box || !box.isConnected) {
      box = createGroupBox(key);
      parent.appendChild(box);
      groupBoxes.set(key, box);
    } else if (bringToEnd && !(sideBySide && depth === 0) && parent.lastElementChild !== box) {
      parent.appendChild(box);
    }
    parent = box.querySelector('.group-body') as HTMLElement;
    depth += 1;
  }
  return parent;
}

function createGroupBox(key: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'group';
  box.dataset.key = key;
  if (collapsedGroups.has(key)) box.classList.add('collapsed');
  if (key === selectedKey) box.classList.add('selected');
  const header = document.createElement('div');
  header.className = 'group-header';
  header.dataset.groupKey = key;
  const body = document.createElement('div');
  body.className = 'group-body';
  box.append(header, body);
  return box;
}

/** A group with an emptied body (all its entries dismissed) is removed. */
function pruneEmptyGroups(): void {
  for (const [key, box] of [...groupBoxes]) {
    const body = box.querySelector('.group-body');
    if (!box.isConnected || (body && body.children.length === 0)) {
      box.remove();
      groupBoxes.delete(key);
    }
  }
}

/** Redraw each box header: caret (from collapse state), label, and item count. */
function refreshGroupHeaders(): void {
  for (const [key, box] of groupBoxes) {
    const header = box.querySelector('.group-header') as HTMLElement;
    const body = box.querySelector('.group-body') as HTMLElement;
    const count = body.querySelectorAll(':scope > .entry, :scope > .group').length;
    const collapsed = box.classList.contains('collapsed');
    const label = groupLabel(state, key);
    // A looped state carries an X-of-Y meter instead of a bare child count, so a
    // 49-source sweep reads as "12 / 49" on one box rather than 49 boxes.
    const meter = stepMeter(state, key);
    const tally = meter
      ? `<span class="group-meter" title="${meter.total !== undefined ? 'elements completed' : 'iterations seen'}">${
          meter.total !== undefined ? `${meter.completed} / ${meter.total}` : `×${meter.completed}`
        }</span>`
      : `<span class="group-count">${count}</span>`;
    const html =
      `<span class="group-caret">${collapsed ? '▸' : '▾'}</span>` +
      `<span class="group-label">${escapeHtml(label)}</span>` +
      tally +
      `<span class="group-tools">` +
      `<button class="group-tool" data-act="collapse" title="Collapse this box and everything inside it">⊟</button>` +
      `<button class="group-tool" data-act="expand" title="Expand this box and everything inside it">⊞</button>` +
      `</span>`;
    // Rewriting every header each frame would replace a button under the pointer mid-click.
    if (renderedHeaders.get(header) === html) continue;
    renderedHeaders.set(header, html);
    header.innerHTML = html;
  }
}

/**
 * Real <img> thumbnails and audio filename chips for a user entry's
 * attachments, above the message body. These must be dedicated elements, not
 * markdown: the renderer escapes all HTML, so a data-URI image could never
 * survive it.
 */
function attachmentsHtml(images?: SessionAttachment[], audio?: SessionAttachment[]): string {
  const thumbs = (images ?? [])
    .map(
      (a) =>
        `<img class="attachment-thumb" src="data:${a.mimeType};base64,${a.data}" alt="${escapeHtml(a.name ?? 'attached image')}">`,
    )
    .join('');
  const files = (audio ?? [])
    .map((a) => `<span class="attachment-file">${escapeHtml(a.name ?? a.mimeType)}</span>`)
    .join('');
  if (!thumbs && !files) return '';
  return (
    `${thumbs ? `<div class="attachment-thumbs">${thumbs}</div>` : ''}` +
    `${files ? `<div class="attachment-files">${files}</div>` : ''}`
  );
}

function entryHtml(entry: Entry): string {
  switch (entry.kind) {
    case 'user':
      return `
        <div class="bubble user${entry.pending ? ' pending' : ''}">
          <div class="role">you${deliveryBadgesHtml(entry)}</div>
          ${attachmentsHtml(entry.images, entry.audio)}
          <div class="body">${renderMarkdown(entry.content)}</div>
        </div>`;

    case 'assistant': {
      const label = entry.source ? escapeHtml(entry.source) : 'assistant';
      const streaming = entry.streaming
        ? '<span class="streaming" title="streaming"></span>'
        : '';
      // Ordered segments interleave reasoning / answer text between and after
      // the tool calls; fall back to the flat fields for restored turns that
      // carry no segments.
      const body = entry.segments.length
        ? entry.segments.map((seg, i) => segmentHtml(seg, i, entry.tools)).join('')
        : legacyAssistantBody(entry);
      return `
        <div class="bubble assistant">
          <div class="role">${label}${streaming}</div>
          ${body}
        </div>`;
    }

    case 'transition': {
      const from = entry.from ? `${escapeHtml(entry.from)} → ` : '';
      const via = entry.transition ? ` <span class="via">via ${escapeHtml(entry.transition)}</span>` : '';
      const who = entry.emitter ? `<span class="emitter">${escapeHtml(entry.emitter)}</span> ` : '';
      return `<div class="marker">${who}${from}<strong>${escapeHtml(entry.to)}</strong>${via}</div>`;
    }

    case 'narration':
      return `<div class="narration">${renderMarkdown(entry.content)}</div>`;

    case 'compaction': {
      const detail =
        entry.before != null && entry.after != null
          ? `${formatCount(entry.before)} → ${formatCount(entry.after)} tokens`
          : entry.strategy;
      return `<div class="divider"><span>context compacted · ${escapeHtml(detail)}</span></div>`;
    }

    case 'notice':
      return (
        `<div class="notice ${entry.level}">` +
        // A failure gets a marker so it reads as an error box in the flow, not
        // just another grey line — the position is the point, so it has to be
        // findable when scrolling a long run.
        (entry.level === 'error' ? '<span class="notice-icon" aria-hidden="true">✗</span>' : '') +
        (entry.markdown
          ? `<div class="notice-text body">${renderMarkdown(entry.content)}</div>`
          : `<span class="notice-text">${escapeHtml(entry.content)}</span>`) +
        `<button class="notice-dismiss" data-dismiss="${entry.id}" title="Dismiss" aria-label="Dismiss">✕</button>` +
        `</div>`
      );

    case 'collapsed':
      return collapsedRunHtml(entry);
  }
}

/**
 * A finished subagent run the outline replay sent as its start and its end.
 * Its steps are read from the server when the user opens it, and drawn on
 * their own (`projectRun`) inside this entry.
 */
function collapsedRunHtml(entry: Extract<Entry, { kind: 'collapsed' }>): string {
  const view = runViews.get(entry.runId);
  const open = view?.open === true;
  const button =
    `<button class="link-button run-toggle" data-run="${escapeHtml(entry.runId)}" data-from="${entry.fromSeq}" data-to="${entry.toSeq}" aria-expanded="${open}">` +
    `${open ? '▾ Hide this run’s steps' : '▸ Show this run’s steps'}</button>`;
  if (!open || !view) return `<div class="collapsed-run">${button}</div>`;
  let body: string;
  if (view.loading) body = `<div class="run-note">Loading…</div>`;
  else if (view.error) body = `<div class="run-note error">${escapeHtml(view.error)}</div>`;
  else if (view.state) {
    body =
      (view.omitted ? `<div class="run-note">${view.omitted.toLocaleString()} earlier steps not shown</div>` : '') +
      runBodyHtml(view.state, entry.runId, entryHtml);
  } else body = '';
  return `<div class="collapsed-run">${button}${body}</div>`;
}

/** Render one ordered slice of an assistant turn. */
function segmentHtml(seg: Segment, index: number, tools: ToolCallEntry[]): string {
  switch (seg.kind) {
    case 'thinking':
      return seg.text
        ? `<div class="disclosure" data-disc="thinking:${index}">Reasoning</div>
           <div class="thinking" hidden>${renderMarkdown(seg.text)}</div>`
        : '';
    case 'text':
      return seg.text ? `<div class="body">${renderMarkdown(seg.text)}</div>` : '';
    case 'tools': {
      const html = seg.ids
        .map((id) => tools.find((t) => t.id === id))
        .filter((t): t is ToolCallEntry => t !== undefined)
        .map(toolHtml)
        .join('');
      return html ? `<div class="tools">${html}</div>` : '';
    }
  }
}

/** Flat rendering for turns without segments (restored/legacy transcripts). */
function legacyAssistantBody(entry: Extract<Entry, { kind: 'assistant' }>): string {
  const thinking = entry.thinking
    ? `<div class="disclosure" data-disc="thinking">Reasoning</div>
       <div class="thinking" hidden>${renderMarkdown(entry.thinking)}</div>`
    : '';
  const tools = entry.tools.map(toolHtml).join('');
  return `${thinking}
    <div class="body">${renderMarkdown(entry.content)}</div>
    ${tools ? `<div class="tools">${tools}</div>` : ''}`;
}

function toolHtml(tool: ToolCallEntry): string {
  const icon = tool.status === 'pending' ? '⋯' : tool.status === 'error' ? '✕' : '✓';
  // The outline replay cut a long result (or argument); read whole, it replaces the preview.
  const whole = tool.truncated ? wholeEvents.get(tool.truncated.seq) : undefined;
  const detail = tool.status === 'error' ? tool.error : whole?.result ?? tool.result;
  const args = whole?.args ?? tool.args;

  // The model's own one-line `wfDescription` when it wrote one; for a Claude
  // Code / Codex call, its tool's own description or a short account of what
  // it touches (`describeToolCall`). The raw name only when there is neither.
  const wfDesc = describeToolCall(tool.name, tool.args, { result: tool.result ?? tool.error, titleOf: (id) => todoTitleOf(id, todoCallList(tool.args)) });
  const label = wfDesc ?? tool.name;

  // Keep the head to a single label so it no longer wraps against inline args.
  // Everything else goes behind a hover (ⓘ): the real tool name — only worth
  // revealing when a wfDescription has hidden it — and the call's arguments.
  const argsText = stringifyArgs(args);
  const info = [wfDesc ? tool.name : '', argsText].filter((s) => s.trim()).join('\n\n');

  const readWhole = !tool.truncated || whole?.args !== undefined || whole?.result !== undefined
    ? ''
    : whole?.loading
      ? `<div class="run-note">Loading…</div>`
      : `<button class="link-button" data-whole="${tool.truncated.seq}">Show all ${tool.truncated.length.toLocaleString()} characters</button>` +
        (whole?.error ? ` <span class="run-note error">${escapeHtml(whole.error)}</span>` : '');
  const wholeArgs = whole?.args !== undefined
    ? `<div class="disclosure" data-disc="args:${escapeHtml(tool.id)}">Arguments</div>
       <pre class="tool-result" hidden>${escapeHtml(argsText)}</pre>`
    : '';
  const body =
    detail === undefined || detail === null
      ? readWhole
        ? `<div class="tool-whole">${readWhole}</div>${wholeArgs}`
        : wholeArgs
      : `${wholeArgs}<div class="disclosure" data-disc="result:${escapeHtml(tool.id)}">Result</div>
         <div class="tool-result-wrap" hidden><pre class="tool-result">${escapeHtml(stringify(detail))}</pre>${readWhole}</div>`;
  return `
    <div class="tool tool-${tool.status}">
      <div class="tool-head">
        <span class="tool-status">${icon}</span>
        <span class="${wfDesc ? 'tool-desc' : 'tool-name'}">${escapeHtml(label)}</span>
        ${
          info
            ? `<span class="tool-info" title="${escapeHtml(info)}" aria-label="Tool call details" role="img">ⓘ</span>`
            : ''
        }
      </div>
      ${body}
    </div>`;
}

/** A TODO element's title for a tool label, from the list the call named (the session's own by default). */
function todoTitleOf(id: string, list: string | undefined): string | undefined {
  return todoTitlesByList([todoState?.snapshot, todoState?.wider], todoState?.snapshot?.list)(id, list);
}

/** Pretty-print a call's arguments for the hover tooltip, minus wfDescription. */
function stringifyArgs(args: unknown): string {
  if (args == null) return '';
  if (typeof args !== 'object') return stringify(args);
  const rest = { ...(args as Record<string, unknown>) };
  delete rest.wfDescription;
  return Object.keys(rest).length === 0 ? '' : stringify(rest);
}

/** The question last answered from the form, put back if the answer fails. */
let lastAnswered: ViewState['awaitingInput'];

function renderHumanInput(): void {
  const request = state.awaitingInput;
  // Iterative workflows answer their HumanInTheLoop through the composer,
  // one message per iteration — a button form would be redundant there.
  if (!request || state.iterative) {
    els.humanInput.setAttribute('hidden', '');
    els.humanInput.innerHTML = '';
    // The same question asked again (a review loop) must draw the form again.
    delete els.humanInput.dataset.key;
    return;
  }

  const key = JSON.stringify(request);
  if (els.humanInput.dataset.key === key) return;
  els.humanInput.dataset.key = key;

  els.humanInput.innerHTML = `
    <div class="prompt">${renderMarkdown(request.prompt)}</div>
    <div class="options"></div>
  `;
  const options = els.humanInput.querySelector('.options')!;

  // A question that takes several options: checkboxes, and one Submit with every ticked name.
  if (request.multiple) {
    const boxes: Array<{ name: string; box: HTMLInputElement }> = [];
    for (const option of request.options) {
      const label = document.createElement('label');
      label.className = 'option-choice';
      const box = document.createElement('input');
      box.type = 'checkbox';
      const text = document.createElement('span');
      text.textContent = option.label || option.name;
      label.append(box, text);
      if (option.description) {
        const hint = document.createElement('small');
        hint.textContent = option.description;
        label.appendChild(hint);
      }
      options.appendChild(label);
      boxes.push({ name: option.name, box });
    }
    const submit = document.createElement('button');
    submit.className = 'option-button';
    submit.textContent = 'Submit';
    submit.disabled = true;
    for (const { box } of boxes) {
      box.addEventListener('change', () => { submit.disabled = !boxes.some((b) => b.box.checked); });
    }
    submit.addEventListener('click', () => {
      vscode.postMessage({ type: 'input', options: boxes.filter((b) => b.box.checked).map((b) => b.name) });
      lastAnswered = request;
      state.awaitingInput = undefined;
      state.sending = true;
      scheduleRender();
    });
    options.appendChild(submit);
    els.humanInput.removeAttribute('hidden');
    return;
  }

  for (const option of request.options) {
    const wrap = document.createElement('div');
    wrap.className = 'option';

    const button = document.createElement('button');
    button.className = 'option-button';
    button.textContent = option.label || option.name;
    if (option.description) button.title = option.description;

    const params = option.requiredParams ?? [];
    const fields: Array<{ name: string; type?: string; el: HTMLInputElement | HTMLTextAreaElement }> = [];

    if (params.length > 0) {
      const form = document.createElement('div');
      form.className = 'option-params';
      for (const param of params) {
        const label = document.createElement('label');
        label.textContent = param.label || param.name;
        const control =
          param.type === 'text' || param.type === 'string'
            ? document.createElement('textarea')
            : document.createElement('input');
        if (control instanceof HTMLInputElement) {
          control.type = param.type === 'number' ? 'number' : 'text';
        } else {
          control.rows = 3;
        }
        label.appendChild(control);
        form.appendChild(label);
        fields.push({ name: param.name, type: param.type, el: control });
      }
      wrap.appendChild(form);
    }

    button.addEventListener('click', () => {
      const payload: Record<string, unknown> = {};
      for (const field of fields) {
        const raw = field.el.value;
        payload[field.name] =
          field.type === 'number'
            ? Number(raw)
            : field.type === 'boolean'
              ? raw === 'true'
              : raw;
      }
      vscode.postMessage({
        type: 'input',
        option: option.name,
        params: fields.length > 0 ? payload : undefined,
      });
      lastAnswered = request;
      state.awaitingInput = undefined;
      state.sending = true;
      scheduleRender();
    });

    wrap.appendChild(button);
    options.appendChild(wrap);
  }

  els.humanInput.removeAttribute('hidden');
}

function renderComposer(): void {
  // Chats always take input, also while a turn runs (queued, or steered into
  // it). Iterative workflows only accept it while parked at their
  // HumanInTheLoop state — that pause *is* the iteration boundary — and lock
  // while the iteration runs.
  const files = pendingAttachments.length > 0;
  const facts = composerFacts(state, deliveryMode, files);
  toggle(els.composer, facts.shown);
  if (!facts.shown) return;
  // A steer is for the running turn only.
  if (!facts.steerable) deliveryMode = 'queue';

  els.input.disabled = facts.locked;
  els.send.disabled = facts.locked;
  els.attach.disabled = facts.locked;
  els.send.textContent = facts.sendLabel;
  els.input.placeholder = facts.placeholder;
  toggle(els.steer, facts.steerable);
  els.steer.setAttribute('aria-pressed', String(facts.delivery === 'steer'));
  els.steer.classList.toggle('active', facts.delivery === 'steer');
  els.steer.disabled = files;
  els.steer.title = steerToggleTitle(facts.delivery, files);

  const queued = state.sessionType === 'chat' ? state.queued : [];
  toggle(els.queued, queued.length > 0);
  const html = queuedStripHtml(queued);
  if (html !== lastQueuedHtml) {
    lastQueuedHtml = html;
    els.queued.innerHTML = html;
  }
}

// ---- helpers ----

function describeSession(): string {
  return sessionKindLabel(state.sessionType, state.iterative);
}

function isScrolledToBottom(): boolean {
  const el = els.transcript;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 60;
}

function toggle(el: HTMLElement, visible: boolean): void {
  if (visible) el.removeAttribute('hidden');
  else el.setAttribute('hidden', '');
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

vscode.postMessage({ type: 'ready' });
