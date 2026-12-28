/**
 * A goal set on a top-level chat. While it is on, the chat carries the
 * `goal_met` / `goal_unreachable` tools, its system prompt states the goal and
 * how to pursue it, and whenever it stops it is reminded of the goal and asked
 * to carry on (GoalDriver). It decides for itself rather than asking the user;
 * only a hard blocker justifies giving up.
 *
 * Guards against a reminder loop: reminders answered three times in a row
 * without a single tool call, or five failed turns in a row, pause the goal
 * (with the reason), and failed turns back the reminders off.
 */
import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import type { ChatGoal, GoalState } from '@syndatis-agent/session-view';

export const GOAL_TOOL_NAMES = ['goal_met', 'goal_unreachable'] as const;
/** Reminders in a row answered without a tool call before the goal is paused. */
export const MAX_IDLE_REMINDERS = 3;
/** Failed turns in a row before the goal is paused. */
export const MAX_FAILED_TURNS = 5;
/** How long after a chat stops it is reminded. */
const GOAL_REMINDER_DELAY_MS = 15_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const MAX_GOAL_CHARS = 4000;

export type GoalChange = { state: GoalState | 'off'; text?: string; outcome?: string };

/** A change applied to a goal; null means cleared. Throws on an impossible change. */
export function changeGoal(current: ChatGoal | null, change: GoalChange, now = new Date()): ChatGoal | null {
  if (change.state === 'off') return null;
  if (!['on', 'paused', 'aborted', 'realized'].includes(change.state)) throw new Error(`Unknown goal state '${String(change.state)}'.`);
  const text = change.text?.trim();
  if (!current && !text) throw new Error('A goal needs its text.');
  if (text && text.length > MAX_GOAL_CHARS) throw new Error(`A goal is at most ${MAX_GOAL_CHARS} characters.`);
  const at = now.toISOString();
  const goal: ChatGoal = !current || (text && text !== current.text)
    ? { text: text!, state: change.state, setAt: at, updatedAt: at, reminders: 0, idleReminders: 0, failedTurns: 0 }
    : { ...current, state: change.state, updatedAt: at };
  if (change.state === 'on') {
    // Turned (back) on: what paused or ended it no longer applies.
    delete goal.outcome;
    delete goal.stoppedAt;
    goal.idleReminders = 0;
    goal.failedTurns = 0;
  }
  if (change.outcome !== undefined) goal.outcome = change.outcome;
  return goal;
}

/** The guards after a turn ends, while the goal is on. */
export function afterTurn(
  goal: ChatGoal,
  turn: { reminder: boolean; failed: boolean; toolCalls: number; error?: string },
  now = new Date(),
): ChatGoal {
  if (goal.state !== 'on') return goal;
  const next = { ...goal };
  if (turn.failed) {
    // Stopped by someone: not a failure, and it holds the reminders anyway.
    if (goal.stoppedAt) return goal;
    next.failedTurns += 1;
    if (next.failedTurns >= MAX_FAILED_TURNS) {
      return changeGoal(next, {
        state: 'paused',
        outcome: `${next.failedTurns} turns in a row failed${turn.error ? ` (last: ${turn.error.slice(0, 300)})` : ''}. Set it on again to continue.`,
      }, now)!;
    }
    return next;
  }
  next.failedTurns = 0;
  next.idleReminders = turn.reminder && turn.toolCalls === 0 ? next.idleReminders + 1 : 0;
  if (next.idleReminders >= MAX_IDLE_REMINDERS) {
    return changeGoal(next, {
      state: 'paused',
      outcome: `${next.idleReminders} reminders in a row were answered without doing anything. Set it on again to continue.`,
    }, now)!;
  }
  return next;
}

/**
 * What clients are told of a goal change: a visible change (set, state,
 * outcome, hold) goes into the transcript; a quiet one (a stop's hold lifted)
 * reaches clients without a line in the flow; counters alone send nothing.
 */
export function goalUpdatedEvent(previous: ChatGoal | null, goal: ChatGoal | null, by: 'user' | 'agent' | 'system', quiet = false):
  { type: 'goal_updated'; data: Record<string, unknown> } | undefined {
  const visible = previous?.state !== goal?.state || previous?.text !== goal?.text || previous?.outcome !== goal?.outcome
    || !!previous?.stoppedAt !== !!goal?.stoppedAt;
  return visible ? { type: 'goal_updated', data: { goal, previousState: previous?.state ?? 'off', by, ...(quiet ? { silent: true } : {}) } } : undefined;
}

/** The goal with the hold a stop put on its reminders lifted. */
export function withoutStop(goal: ChatGoal): ChatGoal {
  const { stoppedAt: _lifted, ...rest } = goal;
  return rest;
}

/** When to remind: soon after a stop, later after failures. */
export function reminderDelay(goal: ChatGoal, base = GOAL_REMINDER_DELAY_MS): number {
  if (goal.failedTurns <= 0) return base;
  return Math.min(MAX_BACKOFF_MS, 60_000 * 3 ** (goal.failedTurns - 1));
}

const DECIDE = 'A choice, a trade-off, an ambiguity, a missing preference or uncertainty about how to proceed is not a blocker: make your best-informed decision yourself (consult subagents, or add a short planning step, when it helps), record the reasoning, and carry on. Do not stop to ask the user.';

/** What the system prompt says while the goal is on. */
export function goalPromptBlock(goal: ChatGoal | null): string {
  if (goal?.state !== 'on') return '';
  return [
    '## Your goal',
    '',
    `The user has set this chat a goal: "${goal.text}"`,
    '',
    'Work toward it until it is achieved; you are reminded of it whenever you stop. Answer a reminder by doing the next piece of work, not by restating the plan.',
    '- When the goal is fully achieved, call `goal_met` with how it was met and the evidence.',
    '- Call `goal_unreachable` only for a hard blocker: something that makes the goal impossible and that no decision of yours can remove (an access, resource or permission you cannot obtain, a proven impossibility, a dependency that does not exist).',
    `- ${DECIDE}`,
  ].join('\n');
}

/** The message a chat is sent when it stops while its goal is on. */
export function goalReminder(goal: ChatGoal): string {
  return [
    `Goal reminder: "${goal.text}"`,
    '',
    'The goal is still on. Continue working toward it now. If it is fully achieved, call goal_met with how it was met and the evidence. Call goal_unreachable only for a hard blocker that no decision of yours can remove.',
    DECIDE,
  ].join('\n');
}

const text = (input: Record<string, unknown>, key: string): string =>
  typeof input[key] === 'string' ? (input[key] as string).trim() : '';

/** The two tools a chat has while its goal is on. `report` ends the goal and returns it. */
export function goalTools(report: (state: 'realized' | 'aborted', outcome: string) => Promise<ChatGoal | null>): Tool[] {
  const answer = (content: unknown, endsTurn: boolean) => ({ content: JSON.stringify(content), endsTurn });
  /** End the goal; a report that cannot be taken (its goal is no longer the one set) is the model's to read. */
  const end = async (state: 'realized' | 'aborted', outcome: string) => {
    try {
      return answer({ ok: true, goal: await report(state, outcome) }, true);
    } catch (err) {
      return answer({ ok: false, error: err instanceof Error ? err.message : String(err) }, false);
    }
  };
  return [
    {
      name: 'goal_met',
      description: 'Report that your goal has been achieved. Call it only when the goal as stated is fully met, describing how, with the evidence (results, commits, numbers). It ends the goal: no more reminders.',
      parameters: [{ name: 'description', type: 'string', required: true, description: 'How the goal was met, with the evidence.' }],
      executor: async (input: Record<string, unknown>) => {
        const description = text(input, 'description');
        if (!description) return answer({ ok: false, error: 'description is required: how the goal was met, with the evidence.' }, false);
        return end('realized', description);
      },
    } as Tool,
    {
      name: 'goal_unreachable',
      description: `Report that your goal cannot be achieved because of a hard blocker: something that makes it impossible and that no decision of yours can remove (an access, resource or permission you cannot obtain, a proven impossibility, a dependency that does not exist). NOT for decisions: ${DECIDE} It ends the goal.`,
      parameters: [
        { name: 'description', type: 'string', required: true, description: 'The blocker, and why it makes the goal impossible.' },
        { name: 'alternatives', type: 'string', required: true, description: 'What you tried or considered to get around it, and why none of it can work.' },
      ],
      executor: async (input: Record<string, unknown>) => {
        const description = text(input, 'description');
        const alternatives = text(input, 'alternatives');
        if (!description || !alternatives) {
          return answer({ ok: false, error: 'Both description (the blocker) and alternatives (what you tried or considered, and why none can work) are required.' }, false);
        }
        return end('aborted', `${description}\n\nAlternatives considered: ${alternatives}`);
      },
    } as Tool,
  ];
}
