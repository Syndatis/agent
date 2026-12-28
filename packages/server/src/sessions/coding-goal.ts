/**
 * The goal of a Claude Code, Codex or Mistral Agents chat. On Claude Code and
 * Codex it is the CLI's own, not the server's (chat-goal.ts): the server sets
 * it, reads back what became of it, and for Codex sends the continuation its
 * TUI would.
 *
 * Claude Code (2.1.322, the build the Agent SDK bundles): `/goal <condition>`
 * sent as a message sets a stop check and starts a turn toward it. After each
 * turn a small model checks the condition; "not met" sends the agent back to
 * work (a "Stop hook feedback" user message on the stream), and after nine
 * refusals in a row the CLI ends the turn anyway, the goal still set. It
 * survives a resume. `/goal clear` ends it. A met or impossible verdict never
 * reaches the SDK stream (`active_goal` goes to stdout only under
 * CLAUDE_CODE_REMOTE), so it is read from the session transcript: every
 * change is a `goal_status` attachment there, and the CLI restores a goal on
 * resume from the last one, as `readClaudeGoalStatus` does.
 *
 * Codex (codex-cli 0.171): the goal is the thread goal. Runs go through
 * `codex app-server` (services/coding/codex-app-server-run.ts), which owns the
 * thread while it runs: a change is made through that process (another one is
 * refused, "thread … already has an active writer"), and with the goal active
 * the app-server starts each next turn itself. With no run live, a change is
 * made on the unloaded thread by a short-lived app-server (thread/goal/set,
 * get, clear), and a goal turned on starts a run that loads the thread
 * (CodingSession.startGoalRun). A `/goal` typed into a Codex chat is read here
 * (parseGoalCommand): the app-server does not parse slash commands.
 *
 * Mistral Agents (Vibe 3.2.7): the server keeps the goal, as on a native chat.
 * Vibe has a goal of its own, but `vibe-acp` offers no way to set, resume or
 * clear it (only the model's create_goal and update_goal reach it), and Vibe
 * suspends it whenever its session closes, which is after each of our runs.
 * So a goal turned on starts a run told about it (`vibeGoalMessage`), the run
 * ends it with goal_met / goal_unreachable over the knowledge bridge, and the
 * GoalDriver starts the next run while it is on.
 */
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ChatGoal, GoalState } from '@syndatis-agent/session-view';

import { CodexAppServer } from '../services/agent/codex-app-server.js';
import { KNOWLEDGE_MCP_NAME } from '../services/KnowledgeMcpBridge.js';

import { goalPromptBlock, goalReminder } from './chat-goal.js';

/** The message that sets (or replaces) a Claude Code goal, or asks Codex's model for one. */
export const goalCommand = (text: string): string => `/goal ${text}`;
export const CLAUDE_GOAL_CLEAR = '/goal clear';
/** Claude Code's prefix for a blocking Stop hook's reason, sent back to the agent as a user message. */
export const STOP_FEEDBACK_PREFIX = 'Stop hook feedback:\n';

/** A message that is a `/goal` command, typed into the chat or sent for the goal panel. */
export function isGoalCommand(content: string): boolean {
  return /^\/goal(\s|$)/.test(content.trim());
}

/**
 * A `/goal` command typed into a Codex or Mistral Agents chat, as the change it asks for:
 * `/goal clear` (or off, stop) clears it, `/goal pause` and `/goal resume`
 * change its state, anything else sets the text. Neither CLI reads them over
 * the protocol the server drives it with.
 */
export function parseGoalCommand(content: string): { state: 'on' | 'paused' | 'off'; text?: string } {
  const rest = content.trim().replace(/^\/goal/, '').trim();
  if (/^(clear|off|stop|cancel)$/i.test(rest)) return { state: 'off' };
  if (/^pause$/i.test(rest)) return { state: 'paused' };
  if (!rest || /^resume$/i.test(rest)) return { state: 'on' };
  return { state: 'on', text: rest };
}

// ---- Mistral Agents ----------------------------------------------------------

/** What Vibe is sent to take up a goal (`reminder`: to carry on with it). It has no system prompt of ours, so each one says it all. */
export function vibeGoalMessage(goal: ChatGoal, reminder: boolean): string {
  return [
    reminder ? goalReminder(goal) : `${goalPromptBlock(goal)}\n\nStart working toward it now.`,
    `goal_met and goal_unreachable are tools of the ${KNOWLEDGE_MCP_NAME} MCP server. This goal is not Vibe's own: do not use create_goal, get_goal or update_goal for it, they do not see it.`,
  ].join('\n\n');
}

// ---- Claude Code -------------------------------------------------------------

/** A `goal_status` attachment of a Claude Code transcript, as the CLI writes it. */
interface ClaudeGoalStatus {
  condition: string;
  met: boolean;
  /** The check found the condition impossible. */
  failed?: boolean;
  /** Written by `/goal` itself: set (met false) or cleared (met true). */
  sentinel?: boolean;
  reason?: string;
}

/** Where Claude Code keeps a session's transcript: its config dir, the cwd with every other character a dash. */
export function claudeTranscriptPath(cwd: string, sessionId: string): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
}

const SCAN_CHUNK = 1024 * 1024;
/** How far back from the end to look. Each check writes one, so the latest is near the end. */
const SCAN_LIMIT = 32 * 1024 * 1024;
const MARKER = Buffer.from('"goal_status"');

/**
 * The last `goal_status` attachment of the main conversation, reading the
 * transcript backwards. `none`: the whole file was read and holds none;
 * `unknown`: no file, or none within the limit.
 */
export async function readClaudeGoalStatus(file: string): Promise<ClaudeGoalStatus | 'none' | 'unknown'> {
  let handle;
  try { handle = await open(file, 'r'); } catch { return 'unknown'; }
  try {
    const { size } = await handle.stat();
    let end = size;
    // The part already read of a line that began in a chunk not read yet.
    let carry = Buffer.alloc(0);
    while (end > 0 && size - end < SCAN_LIMIT) {
      const start = Math.max(0, end - SCAN_CHUNK);
      const chunk = Buffer.alloc(end - start);
      await handle.read(chunk, 0, chunk.length, start);
      end = start;
      const data = Buffer.concat([chunk, carry]);
      // Unless this chunk starts the file, its first line began further back.
      const cut = start === 0 ? -1 : data.indexOf(0x0a);
      if (start > 0 && cut === -1) { carry = data; continue; }
      carry = start === 0 ? Buffer.alloc(0) : data.subarray(0, cut);
      const body = start === 0 ? data : data.subarray(cut + 1);
      if (body.indexOf(MARKER) === -1) continue;
      const lines = body.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"goal_status"')) continue;
        const status = goalStatusOf(lines[i]);
        if (status) return status;
      }
    }
    return end === 0 ? 'none' : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    await handle.close();
  }
}

function goalStatusOf(line: string): ClaudeGoalStatus | undefined {
  try {
    const entry = JSON.parse(line) as { type?: string; isSidechain?: boolean; attachment?: Record<string, unknown> };
    const a = entry.attachment;
    if (entry.type !== 'attachment' || entry.isSidechain || a?.type !== 'goal_status' || typeof a.condition !== 'string') return undefined;
    return {
      condition: a.condition, met: a.met === true,
      ...(a.failed === true ? { failed: true } : {}),
      ...(a.sentinel === true ? { sentinel: true } : {}),
      ...(typeof a.reason === 'string' && a.reason.trim() ? { reason: a.reason.trim() } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The goal as the CLI holds it after `status`, read the way the CLI restores
 * one: met or failed ends it, a met sentinel is `/goal clear`, and anything
 * else is a goal still set.
 */
export function claudeGoalFromStatus(current: ChatGoal | null, status: ClaudeGoalStatus | 'none', now = new Date()): ChatGoal | null {
  if (status === 'none' || (status.met && status.sentinel)) return null;
  // An ended goal is shown as it ended, never brought back once cleared:
  // `/goal clear` after the CLI ended it writes nothing new.
  if (!current && (status.met || status.failed)) return null;
  const state: GoalState = status.met ? 'realized' : status.failed ? 'aborted' : 'on';
  const outcome = state !== 'on' ? status.reason : undefined;
  if (current?.text === status.condition && current.state === state && current.outcome === outcome) return current;
  const at = now.toISOString();
  return {
    text: status.condition, state, agent: 'claude-code',
    setAt: current?.text === status.condition ? current.setAt : at, updatedAt: at,
    reminders: 0, idleReminders: 0, failedTurns: 0,
    ...(outcome ? { outcome } : {}),
  };
}

/** The reason a "Stop hook feedback" message gives for `condition`, or undefined when it is another hook's. */
export function goalCheckReason(feedback: string, condition: string | undefined): string | undefined {
  const prefix = condition ? `[${condition}]: ` : undefined;
  return prefix && feedback.startsWith(prefix) ? feedback.slice(prefix.length).trim() : undefined;
}

// ---- Codex -------------------------------------------------------------------

type CodexGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
/** A thread goal as `codex app-server` answers it. */
export interface CodexThreadGoal { objective: string; status: CodexGoalStatus; tokensUsed?: number; timeUsedSeconds?: number }
export type CodexGoalMethod = 'thread/goal/get' | 'thread/goal/set' | 'thread/goal/clear';

/** One goal request to Codex's app-server, in a process of its own that ends with it. */
export async function codexGoalRequest(method: CodexGoalMethod, params: Record<string, unknown>): Promise<{ goal?: CodexThreadGoal | null; cleared?: boolean }> {
  const client = new CodexAppServer();
  try {
    return await client.request(method, params, { timeoutMs: 15_000 });
  } finally {
    await client.close();
  }
}

const CODEX_STATES: Record<CodexGoalStatus, { state: GoalState; outcome?: string }> = {
  active: { state: 'on' },
  paused: { state: 'paused' },
  blocked: { state: 'paused', outcome: 'Codex marked the goal blocked: the same blocker held for three turns in a row. Resume it to try again.' },
  budgetLimited: { state: 'paused', outcome: "Codex stopped: the goal's token budget is used up." },
  usageLimited: { state: 'paused', outcome: 'Codex stopped: the account reached its usage limit.' },
  complete: { state: 'realized', outcome: 'Codex marked the goal complete.' },
};

/** Our state for a goal Codex reports. */
export const CODEX_GOAL_STATUS: Partial<Record<GoalState, CodexGoalStatus>> = { on: 'active', paused: 'paused', realized: 'complete' };

/**
 * The goal as Codex holds it. Its objective is the text (what Codex pursues);
 * the counters carry on while the objective stays the same, and an outcome of
 * ours (a guard that paused it) stays while Codex gives none.
 */
export function codexGoalFromThread(current: ChatGoal | null, goal: CodexThreadGoal | null | undefined, now = new Date()): ChatGoal | null {
  if (!goal) return null;
  const { state, outcome: theirs } = CODEX_STATES[goal.status] ?? { state: 'on' as const };
  const same = current?.text === goal.objective;
  const outcome = theirs ?? (same && current?.state === state ? current.outcome : undefined);
  if (same && current!.state === state && current!.outcome === outcome) return current;
  const at = now.toISOString();
  return {
    text: goal.objective, state, agent: 'codex',
    setAt: same ? current!.setAt : at, updatedAt: at,
    reminders: same ? current!.reminders : 0,
    idleReminders: same && state === 'on' ? current!.idleReminders : 0,
    failedTurns: same && state === 'on' ? current!.failedTurns : 0,
    ...(outcome ? { outcome } : {}),
    ...(same && state === 'on' && current!.stoppedAt ? { stoppedAt: current!.stoppedAt } : {}),
  };
}
