/**
 * Keeps chats with a goal working: when one comes to rest while its goal is
 * on, it is reminded of the goal a little later (chat-goal.ts says what the
 * reminder says and when a goal pauses itself). Not while:
 * - the chat is busy, or someone stopped it (until its next turn),
 * - its task is paused on the dashboard,
 * - something it started is still running (it is waiting on that).
 * A sweep picks up goals the server was not watching, after a restart.
 *
 * A Codex chat's goal is Codex's own thread goal, and while a run is live the
 * app-server starts each next turn itself; a "reminder" starts a run on the
 * goal when none is live (after a run ended with the goal still on, or after
 * a restart; CodingSession.remindGoal). A Mistral Agents chat's goal is kept by
 * the server: each reminder is a run of its own. A Claude Code chat's goal is never
 * reminded: its own stop check keeps it working.
 */
import type { ChatGoal } from '@syndatis-agent/session-view';

import { reminderDelay } from '../sessions/chat-goal.js';
import { ChatSession } from '../sessions/ChatSession.js';
import { CodingSession } from '../sessions/CodingSession.js';
import type { Session } from '../sessions/Session.js';
import type { SessionSnapshot } from '../sessions/types.js';

import type { ChatHistoryStore } from './ChatHistoryStore.js';

export interface GoalSessions {
  getSession(id: string): Session | null;
  getOrResumeSession(id: string): Promise<Session | null>;
  listSessions(): SessionSnapshot[];
  isTaskPaused(id: string): Promise<boolean>;
}

const BUSY = new Set(['running', 'waiting-input']);
/** How long to wait before looking again at a chat whose delegates are still running. */
const CHILDREN_RECHECK_MS = 60_000;

export class GoalDriver {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private sweep?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly sessions: GoalSessions,
    private readonly store?: ChatHistoryStore,
    private readonly delayMs?: number,
  ) {}

  /** A chat came to rest or its goal changed: remind it later, if its goal is on. */
  schedule(id: string, goal: ChatGoal | null, delay?: number): void {
    const existing = this.timers.get(id);
    if (existing) clearTimeout(existing);
    this.timers.delete(id);
    if (this.stopped || goal?.state !== 'on' || goal.stoppedAt || goal.agent === 'claude-code') return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.fire(id).catch((err) => console.warn(`[GoalDriver] ${id}:`, err));
    }, delay ?? reminderDelay(goal, this.delayMs));
    timer.unref?.();
    this.timers.set(id, timer);
  }

  /** Remind it now, if it is still the moment. True when a reminder was sent. */
  async fire(id: string): Promise<boolean> {
    if (this.stopped) return false;
    // Checked first, so a paused task that left memory is not loaded back.
    if (await this.sessions.isTaskPaused(id)) return false;
    const session = await this.sessions.getOrResumeSession(id);
    if (!(session instanceof ChatSession) && !(session instanceof CodingSession)) return false;
    const goal = session.goal;
    if (goal?.state !== 'on' || goal.stoppedAt || !session.isQuiescent()) return false;
    if (this.runningUnder(id)) {
      this.schedule(id, goal, CHILDREN_RECHECK_MS);
      return false;
    }
    return session.remindGoal();
  }

  /** Whether anything this chat started (at any depth) is still running. */
  private runningUnder(id: string): boolean {
    const snapshots = this.sessions.listSessions();
    const parentOf = new Map(snapshots.map((s) => [s.id, s.metadata?.parentSessionId as string | undefined]));
    for (const s of snapshots) {
      if (!BUSY.has(s.status)) continue;
      const seen = new Set<string>();
      for (let parent = parentOf.get(s.id); parent && !seen.has(parent); parent = parentOf.get(parent)) {
        if (parent === id) return true;
        seen.add(parent);
      }
    }
    return false;
  }

  /** Look over every goal that is on, now and then: ones nothing is watching get scheduled. */
  start(everyMs = 60_000): void {
    if (this.sweep) return;
    const look = () => void this.sweepOnce().catch((err) => console.warn('[GoalDriver] sweep failed:', err));
    this.sweep = setInterval(look, everyMs);
    this.sweep.unref?.();
    const first = setTimeout(look, Math.min(everyMs, 30_000));
    first.unref?.();
  }

  async sweepOnce(): Promise<void> {
    const goals = new Map<string, ChatGoal>();
    for (const { sessionId, goal } of (await this.store?.listGoalSessions()) ?? []) goals.set(sessionId, goal);
    for (const s of this.sessions.listSessions()) {
      const goal = s.metadata?.goal as ChatGoal | undefined;
      if (goal) goals.set(s.id, goal);
      else goals.delete(s.id);
    }
    for (const [id, goal] of goals) {
      if (this.timers.has(id)) continue;
      const live = this.sessions.getSession(id);
      if (live && BUSY.has(live.status)) continue;
      if (await this.sessions.isTaskPaused(id)) continue;
      this.schedule(id, goal);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.sweep) clearInterval(this.sweep);
    this.sweep = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
