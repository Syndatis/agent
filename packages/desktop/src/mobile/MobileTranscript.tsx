/**
 * The transcript, compacted for a phone.
 *
 * **Chat** shows the conversation: the user's messages, the agent's answers,
 * and one card per delegation (a subagent, a workflow) in place of that
 * delegation's every step. Reasoning is folded behind a pill and hidden
 * entirely unless the user opts in; a turn's tool calls are one pill that
 * opens into a list.
 *
 * **Steps** is the whole tree — every box the desktop draws — as an
 * accordion, folded by default, so a council with three hundred steps is a
 * screen of headings with counts and a pulsing dot on whatever is running.
 */
import {
  describeToolCall,
  isGroupVisible,
  projectRun,
  stepMeter,
  visibleEntries,
  type Entry,
  type GroupPath,
  type ToolCallEntry,
  type ViewState,
} from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { MessageTextBlock } from '../components/Message';
import { buildTree } from '../components/TranscriptTree';
import { getRunEvents, getSessionEvent } from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './mobile.module.css';

export interface TranscriptOptions {
  showReasoning: boolean;
  /** For what a row loads on demand: a closed subagent run, a cut tool result. */
  sessionId?: string;
}

// ---- one entry -----------------------------------------------------

export const EntryRow: React.FC<{ entry: Entry; options: TranscriptOptions }> = ({ entry, options }) => {
  switch (entry.kind) {
    case 'user':
      return (
        <div className={styles.bubbleUser} data-pending={entry.pending ? 'true' : undefined} data-testid="m-user">
          {(entry.delivery || entry.from) && (
            // How a message sent while the agent worked reached it, and whether a reflection chat sent it.
            <div className={styles.userMarks} data-testid="m-user-delivery">
              {entry.from === 'reflection' && <span className={styles.userMark}>from reflection</span>}
              {entry.delivery && (
                <span className={styles.userMark} data-mode={entry.delivery}>{entry.delivery === 'steer' ? 'steered in' : 'sent from queue'}</span>
              )}
            </div>
          )}
          {entry.content}
          {(entry.images?.length || entry.audio?.length) ? (
            <div className={styles.bubbleFiles} data-testid="m-user-files">
              {entry.images?.map((image, i) => (
                <img key={`i${i}`} className={styles.bubbleImage} src={`data:${image.mimeType};base64,${image.data}`} alt={image.name ?? 'Attached image'} />
              ))}
              {entry.audio?.map((clip, i) => (
                <span key={`a${i}`} className={styles.bubbleAudio}>♪ {clip.name ?? 'audio'}</span>
              ))}
            </div>
          ) : null}
        </div>
      );
    case 'assistant':
      return <AssistantRow entry={entry} options={options} />;
    case 'transition':
      return (
        <div className={styles.line} data-testid="m-transition">
          <span className={styles.lineArrow}>→</span>
          <span>{entry.to}</span>
          {entry.emitter && <span>· {entry.emitter}</span>}
        </div>
      );
    case 'notice':
      return (
        <div className={`${styles.line} ${entry.level === 'error' ? styles.lineError : ''}`} data-testid="m-notice">
          {entry.content}
        </div>
      );
    case 'narration':
      return (
        <div className={styles.line} data-testid="m-narration">
          ⟳ {entry.content}
        </div>
      );
    case 'compaction':
      return (
        <div className={styles.line} data-testid="m-compaction">
          ⧉ Context compacted{entry.before !== null && entry.after !== null ? `: ${fmt(entry.before)} → ${fmt(entry.after)} tokens` : ''}
        </div>
      );
    case 'collapsed':
      return <CollapsedRun entry={entry} options={options} />;
  }
};

/**
 * A subagent run the outline replay left closed, loaded and projected on its
 * own when opened: replaying every run's steps on open took minutes here.
 */
const CollapsedRun: React.FC<{ entry: Extract<Entry, { kind: 'collapsed' }>; options: TranscriptOptions }> = ({ entry, options }) => {
  const [open, setOpen] = useState(false);
  const [run, setRun] = useState<{ state: ViewState; omitted: number } | null>(null);
  const [error, setError] = useState('');
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const toggle = () => {
    setOpen((o) => !o);
    if (run || !options.sessionId) return;
    setError('');
    getRunEvents(options.sessionId, entry.runId, entry.fromSeq, entry.toSeq)
      .then(({ events, omitted }) => setRun({ state: projectRun(events as Parameters<typeof projectRun>[0]), omitted }))
      .catch((err: unknown) => setError(errorText(err)));
  };
  const tree = run ? buildTree(run.state, visibleEntries(run.state)) : [];
  return (
    <div data-testid="m-collapsed-run">
      <button type="button" className={styles.pill} onClick={toggle} aria-expanded={open}>
        {open ? 'Hide this run’s steps' : 'Show this run’s steps'}
      </button>
      {open && !run && !error && <div className={styles.line}>Loading…</div>}
      {open && error && <div className={`${styles.line} ${styles.lineError}`}>{error}</div>}
      {open && run && (
        <div className={styles.details}>
          {run.omitted > 0 && <div className={styles.line}>{run.omitted.toLocaleString()} earlier steps not shown</div>}
          {tree.map((node) => (
            <TreeNode
              key={nodeKey(node)}
              node={node}
              state={run.state}
              options={options}
              open={openKeys}
              onToggle={(key) => setOpenKeys((prev) => {
                const next = new Set(prev);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })}
            />
          ))}
        </div>
      )}
    </div>
  );
};

function fmt(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

const AssistantRow: React.FC<{ entry: Extract<Entry, { kind: 'assistant' }>; options: TranscriptOptions }> = ({
  entry,
  options,
}) => {
  const [toolsOpen, setToolsOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const text = entry.segments.length
    ? entry.segments
        .filter((s): s is Extract<typeof s, { kind: 'text' }> => s.kind === 'text')
        .map((s) => s.text)
        .join('')
    : entry.content;
  const thinking = entry.segments.length
    ? entry.segments
        .filter((s): s is Extract<typeof s, { kind: 'thinking' }> => s.kind === 'thinking')
        .map((s) => s.text)
        .join('\n\n')
    : entry.thinking;
  const hasTools = entry.tools.length > 0;
  if (!text && !thinking && !hasTools && !entry.streaming) return null;
  const pendingTools = entry.tools.filter((t) => t.status === 'pending').length;
  const failedTools = entry.tools.filter((t) => t.status === 'error').length;

  return (
    <div className={styles.bubbleAgent} data-testid="m-assistant">
      {entry.source && <span className={styles.source}>{entry.source}</span>}
      {options.showReasoning && thinking && (
        <>
          <button
            type="button"
            className={styles.pill}
            aria-expanded={thinkingOpen}
            onClick={() => setThinkingOpen((o) => !o)}
            data-testid="m-reasoning-pill"
          >
            {thinkingOpen ? 'Hide reasoning' : 'Reasoning'}
          </button>
          {thinkingOpen && <div className={`${styles.details} ${styles.thinking}`}>{thinking}</div>}
        </>
      )}
      {hasTools && (
        <>
          <button
            type="button"
            className={styles.pill}
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((o) => !o)}
            data-testid="m-tools-pill"
          >
            🔧 {entry.tools.length} {entry.tools.length === 1 ? 'tool call' : 'tool calls'}
            {pendingTools ? ` · ${pendingTools} running` : ''}
            {failedTools ? ` · ${failedTools} failed` : ''}
          </button>
          {toolsOpen && (
            <div className={styles.details}>
              {entry.tools.map((t) => (
                <ToolRow key={t.id} call={t} options={options} />
              ))}
            </div>
          )}
        </>
      )}
      {text ? <MessageTextBlock text={text} /> : null}
      {entry.streaming && <span className={styles.streamingDot} aria-label="generating" />}
    </div>
  );
};

const ToolRow: React.FC<{ call: ToolCallEntry; options: TranscriptOptions }> = ({ call, options }) => {
  const [open, setOpen] = useState(false);
  // The replay sent a preview of a long result or argument; the whole of it is one request away.
  const [whole, setWhole] = useState<{ args?: unknown; result?: unknown } | null>(null);
  const loadWhole = () => {
    if (!options.sessionId || !call.truncated) return;
    getSessionEvent(options.sessionId, call.truncated.seq)
      .then(({ event }) => {
        const data = (event.data ?? {}) as { arguments?: unknown; result?: unknown };
        setWhole(event.type.endsWith('tool_call') ? { args: data.arguments } : { result: data.result });
      })
      .catch(() => setWhole(null));
  };
  const args = whole?.args ?? call.args;
  const body = call.error ?? whole?.result ?? call.result;
  // What the agent said it was doing (or what the call touches), not the raw name.
  const label = describeToolCall(call.name, call.args);
  return (
    <div className={styles.tool}>
      <button type="button" className={styles.toolHead} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={label ? styles.toolDesc : styles.toolName} title={label ? call.name : undefined}>
          {label ?? call.name}
        </span>
        <span className={styles.toolStatus} data-status={call.status}>
          {call.status}
        </span>
      </button>
      {open && (
        <>
          {args !== undefined && <pre className={styles.pre}>{whole?.args !== undefined ? stringify(args) : clip(stringify(args))}</pre>}
          {body !== undefined && <pre className={styles.pre}>{whole?.result !== undefined ? stringify(body) : clip(stringify(body))}</pre>}
          {call.truncated && !whole && options.sessionId && (
            <button type="button" className={styles.pill} onClick={loadWhole}>
              Show all {call.truncated.length.toLocaleString()} characters
            </button>
          )}
        </>
      )}
    </div>
  );
};

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 1);
  } catch {
    return String(value);
  }
}

const CLIP = 4000;
function clip(s: string): string {
  return s.length > CLIP ? `${s.slice(0, CLIP)}\n… (${s.length - CLIP} more characters)` : s;
}

// ---- the Chat tab: conversation plus one card per delegation -------

export type ChatItem = { kind: 'entry'; entry: Entry } | { kind: 'delegation'; key: string; entries: Entry[] };

/**
 * Fold the flat entry list into what the Chat tab shows. Root entries stay;
 * every entry under one top-level box joins that box's card, placed where
 * the delegation began. Each delegation run has its own box key, so runs
 * that ran side by side — their entries interleaved — still come out as one
 * card each, and a persona delegated to again later gets a card of its own.
 */
export function chatItems(state: ViewState, entries: Entry[]): ChatItem[] {
  const items: ChatItem[] = [];
  const cards = new Map<string, Extract<ChatItem, { kind: 'delegation' }>>();
  for (const entry of entries) {
    const path = ((entry as { path?: GroupPath }).path ?? []).filter((k) => isGroupVisible(state, k));
    if (path.length === 0) {
      items.push({ kind: 'entry', entry });
      continue;
    }
    const key = path[0];
    const card = cards.get(key);
    if (card) card.entries.push(entry);
    else {
      const created = { kind: 'delegation' as const, key, entries: [entry] };
      cards.set(key, created);
      items.push(created);
    }
  }
  return items;
}

/** Chat items drawn when a session opens; earlier ones come in pages as the user scrolls up. */
export const CHAT_PAGE = 30;

/** The history before the window the session opened at, as the stream hook loads it. */
export interface EarlierControl {
  /** Something is stored before what was loaded (`state.earlierBefore`). */
  available: boolean;
  loading: boolean;
  error: string | null;
  /** Counts the pages taken in. */
  generation: number;
  load: () => void;
}

export const ChatList: React.FC<{
  state: ViewState;
  options: TranscriptOptions;
  onOpenDelegation: (key: string) => void;
  earlier?: EarlierControl;
}> = ({ state, options, onOpenDelegation, earlier }) => {
  // Drawing a long chat whole (every bubble's markdown) took a second of a
  // phone's main thread before anything was usable; the tail is enough.
  const [shown, setShown] = useState(CHAT_PAGE);
  const topRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  // Where the reader was when a page from the server was asked for, and how many items there were.
  const pending = useRef<{ count: number; height: number; top: number } | null>(null);
  const entries = visibleEntries(state);
  const items = entries.length ? chatItems(state, entries) : [];
  const hidden = Math.max(0, items.length - shown);
  const fetchable = hidden === 0 && !!earlier?.available && !earlier.loading && !earlier.error;

  const showEarlier = useCallback(() => {
    const scroller = topRef.current?.parentElement;
    if (scroller) anchor.current = { height: scroller.scrollHeight, top: scroller.scrollTop };
    setShown((n) => n + CHAT_PAGE);
  }, []);

  // Read when asked, so the callback (and the observer built on it) outlives renders.
  const live = useRef({ earlier, count: items.length });
  live.current = { earlier, count: items.length };
  const loadEarlier = useCallback(() => {
    const scroller = topRef.current?.parentElement;
    pending.current = { count: live.current.count, height: scroller?.scrollHeight ?? 0, top: scroller?.scrollTop ?? 0 };
    live.current.earlier?.load();
  }, []);

  // Keep what the user was reading in place when earlier items appear above it.
  useLayoutEffect(() => {
    const scroller = topRef.current?.parentElement;
    if (!scroller || !anchor.current) return;
    scroller.scrollTop = anchor.current.top + (scroller.scrollHeight - anchor.current.height);
    anchor.current = null;
  }, [shown]);

  // A page from the server came in: draw it above, the reader staying where they were.
  useLayoutEffect(() => {
    const was = pending.current;
    if (!was) return;
    pending.current = null;
    const added = items.length - was.count;
    if (added <= 0) return;
    anchor.current = { height: was.height, top: was.top };
    setShown((n) => n + added);
    // `items` is read as of this page; the generation is what announces one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [earlier?.generation]);

  // Scrolling up to the first drawn item loads the page before it: drawn
  // already, or else from the server.
  useEffect(() => {
    const el = topRef.current;
    if (!el || (hidden === 0 && !fetchable) || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((seen) => {
      if (!seen.some((e) => e.isIntersecting)) return;
      if (hidden > 0) showEarlier();
      else loadEarlier();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hidden, fetchable, showEarlier, loadEarlier]);

  if (items.length === 0 && !earlier?.available) return <div className={styles.empty}>No messages yet.</div>;
  const first = items.length - Math.min(items.length, shown);
  return (
    <>
      <div ref={topRef}>
        {hidden > 0 && (
          <button type="button" className={styles.pill} onClick={showEarlier} data-testid="m-show-earlier">
            Show {Math.min(hidden, CHAT_PAGE)} earlier of {hidden}
          </button>
        )}
        {hidden === 0 && earlier?.available && (
          <div className={styles.earlier} data-testid="m-load-earlier">
            {earlier.loading ? (
              <>
                <span className={styles.spinner} aria-hidden="true" />
                <span role="status">Loading earlier messages…</span>
              </>
            ) : earlier.error ? (
              <>
                <span role="alert">Could not load earlier messages: {earlier.error}</span>
                <button type="button" className={styles.pill} onClick={loadEarlier}>Retry</button>
              </>
            ) : (
              <button type="button" className={styles.pill} onClick={loadEarlier}>
                Earlier messages not loaded — Load earlier
              </button>
            )}
          </div>
        )}
      </div>
      {items.slice(first).map((item, j) =>
        item.kind === 'entry' ? (
          <EntryRow key={item.entry.id} entry={item.entry} options={options} />
        ) : (
          <DelegationCard key={`${item.key}:${first + j}`} state={state} item={item} onOpen={onOpenDelegation} />
        ),
      )}
    </>
  );
};

const DelegationCard: React.FC<{
  state: ViewState;
  item: Extract<ChatItem, { kind: 'delegation' }>;
  onOpen: (key: string) => void;
}> = ({ state, item, onOpen }) => {
  const label = state.groupLabels[item.key] ?? deriveLabel(item.key);
  const active = item.entries.some((e) => e.kind === 'assistant' && e.streaming);
  const failed = item.entries.some((e) => e.kind === 'notice' && e.level === 'error');
  const steps = new Set(
    item.entries.flatMap((e) => ((e as { path?: GroupPath }).path ?? []).filter((k) => isGroupVisible(state, k)).slice(1, 2)),
  ).size;
  return (
    <button type="button" className={styles.card} onClick={() => onOpen(item.key)} data-testid="m-delegation">
      <span className={styles.cardIcon}>{active ? '⏳' : failed ? '⚠️' : '🧩'}</span>
      <span className={styles.cardBody}>
        <span className={styles.cardTitle}>
          {label}
          {active && <span className={styles.streamingDot} />}
        </span>
        <span className={styles.cardMeta}>
          {steps ? `${steps} ${steps === 1 ? 'step' : 'steps'} · ` : ''}
          {item.entries.length} {item.entries.length === 1 ? 'entry' : 'entries'}
          {active ? ' · running' : failed ? ' · failed' : ''}
        </span>
      </span>
      <span className={styles.chevron}>›</span>
    </button>
  );
};

function deriveLabel(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

// ---- the Steps tab: the whole tree as an accordion -----------------

type Node = ReturnType<typeof buildTree>[number];

export const StepsTree: React.FC<{
  state: ViewState;
  options: TranscriptOptions;
  /** Keys unfolded by the user (or by opening a card from Chat). */
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
}> = ({ state, options, open, onToggle }) => {
  const entries = visibleEntries(state);
  const tree = buildTree(state, entries);
  const groups = tree.filter((n) => n.kind === 'group');
  if (groups.length === 0) return <div className={styles.empty}>No delegations or workflow steps yet.</div>;
  return (
    <>
      {groups.map((node) => (
        <TreeNode key={nodeKey(node)} node={node} state={state} options={options} open={open} onToggle={onToggle} />
      ))}
    </>
  );
};

const TreeNode: React.FC<{
  node: Node;
  state: ViewState;
  options: TranscriptOptions;
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
}> = ({ node, state, options, open, onToggle }) => {
  if (node.kind === 'entry') return <EntryRow entry={node.entry} options={options} />;
  const isOpen = open.has(node.key);
  const label = state.groupLabels[node.key] ?? deriveLabel(node.key);
  const meter = stepMeter(state, node.key);
  const active = hasStreaming(node);
  const tally = meter
    ? meter.total !== undefined
      ? `${meter.completed} / ${meter.total}`
      : `×${meter.completed}`
    : String(countLeaves(node));
  return (
    <div className={styles.node} data-testid="m-node" data-key={node.key}>
      <button
        type="button"
        className={styles.nodeHead}
        aria-expanded={isOpen}
        data-active={active ? 'true' : undefined}
        onClick={() => onToggle(node.key)}
      >
        <span className={styles.nodeCaret}>{isOpen ? '▾' : '▸'}</span>
        <span className={styles.nodeLabel}>{label}</span>
        <span className={styles.nodeTally}>{tally}</span>
      </button>
      {isOpen && (
        <div className={styles.nodeBody}>
          {node.children.length === 0 ? (
            <div className={styles.line}>no activity yet</div>
          ) : (
            node.children.map((child) => (
              <TreeNode key={nodeKey(child)} node={child} state={state} options={options} open={open} onToggle={onToggle} />
            ))
          )}
        </div>
      )}
    </div>
  );
};

function hasStreaming(node: Node): boolean {
  if (node.kind === 'entry') return node.entry.kind === 'assistant' && node.entry.streaming;
  return node.children.some(hasStreaming);
}

function countLeaves(node: Node): number {
  if (node.kind === 'entry') return 1;
  return node.children.reduce((n, c) => n + countLeaves(c), 0);
}

function nodeKey(node: Node): string {
  return node.kind === 'group' ? `g:${node.key}` : `e:${node.entry.id}`;
}

/** Top-level delegation count, for the Steps tab's badge. */
export function delegationCount(state: ViewState): number {
  return buildTree(state, visibleEntries(state)).filter((n) => n.kind === 'group').length;
}
