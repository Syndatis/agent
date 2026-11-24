/**
 * The decisions behind the session header and side panes, kept out of the
 * DOM code so they can be tested: which controls a session offers, what the
 * goal pill reads, when the TODO pane is on screen, and what a whole event
 * read back for a cut tool call holds.
 */
import type { SessionEventLike, ViewState } from '@syndatis-agent/session-view';

import type { TodoSyncState } from '../../todo/todo-sync';

/** The parts of a snapshot's metadata the header reads. */
export interface SessionMeta {
  externalProvider?: unknown;
  parentSessionId?: unknown;
  goal?: unknown;
  [key: string]: unknown;
}

export type GoalView = NonNullable<ViewState['goal']>;

export interface HeaderFacts {
  /** A top-level chat: it can carry a goal (on Claude Code or Codex, the CLI's own /goal). */
  showGoal: boolean;
  /** The goal as the stream last reported it, else as the snapshot had it. */
  goal: GoalView | null;
  /** A workflow run that stopped short of completing. */
  showResume: boolean;
  /** Compacting applies to a chat this server runs itself. */
  showCompact: boolean;
}

const LIVE = new Set(['running', 'waiting-input']);

export function headerFacts(state: Pick<ViewState, 'sessionType' | 'status' | 'goal'>, meta: SessionMeta): HeaderFacts {
  const external = typeof meta.externalProvider === 'string' && meta.externalProvider !== '';
  const topLevel = !(typeof meta.parentSessionId === 'string' && meta.parentSessionId !== '');
  const chat = state.sessionType === 'chat';
  const snapshotGoal = meta.goal && typeof meta.goal === 'object' ? (meta.goal as GoalView) : null;
  return {
    showGoal: chat && topLevel && (!external || meta.externalProvider === 'claude-code' || meta.externalProvider === 'codex'),
    goal: state.goal !== undefined ? state.goal : snapshotGoal,
    showResume: state.sessionType === 'workflow' && !LIVE.has(state.status) && state.status !== 'completed',
    showCompact: chat && !external,
  };
}

/** "Set goal", "Goal · on", "Goal · on hold" (stopped mid-turn), "Goal · realized". */
export function goalPillLabel(goal: GoalView | null): string {
  if (!goal) return 'Set goal';
  return `Goal · ${goal.state === 'on' && goal.stoppedAt ? 'on hold' : goal.state}`;
}

/**
 * The TODO pane's preference: `auto` shows it once the session's own list has
 * an element (never as an overlay on a narrow pane); `open` and `hidden` are
 * the user's explicit choice and win over everything.
 */
export type TodoPreference = 'auto' | 'open' | 'hidden';

export function todoPanelShown(preference: TodoPreference, state: TodoSyncState | undefined, narrow: boolean): boolean {
  if (preference !== 'auto') return preference === 'open';
  if (narrow) return false;
  return (state?.snapshot?.elements.length ?? 0) > 0;
}

/** A cut tool call's event read whole: its arguments (a call) or its result. */
export interface WholeEvent {
  loading?: boolean;
  error?: string;
  args?: unknown;
  result?: unknown;
}

export function wholeFromEvent(event: SessionEventLike): WholeEvent {
  const data = (event.data ?? {}) as { arguments?: unknown; args?: unknown; result?: unknown; error?: unknown };
  return event.type.endsWith('tool_call') || event.type === 'tool_call_requested'
    ? { args: data.arguments ?? data.args }
    : { result: data.result ?? data.error };
}
