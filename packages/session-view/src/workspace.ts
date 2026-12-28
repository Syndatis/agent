/** The project every unfiled session goes to (core's `WorkspaceRegistry`); it cannot be removed. */
export const GENERAL_PROJECT_ID = 'general';

/** A project's built-in Default task, where its unfiled sessions go. */
export function defaultTaskId(projectId: string): string {
  return `${projectId}:default`;
}

export type WorkStatus = 'planned' | 'active' | 'blocked' | 'done';

export interface WorkStatusFields {
  status?: WorkStatus;
  statusNote?: string;
  nextStep?: string;
}

/**
 * The coding agents a chat can drive instead of an executor. Core's
 * `AgentProvider` (types/connection.ts) must list the same ids; a unit test
 * compares them.
 */
export const CODING_PROVIDERS = ['claude-code', 'codex', 'antigravity', 'mistral-agents'] as const;
export type CodingProvider = (typeof CODING_PROVIDERS)[number];
export type TaskExecutor = 'syndatis' | CodingProvider;
export interface ExecutionSettings {
  model?: string;
  effort?: string;
}
export interface ExecutorModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
}
export interface ExecutorModelCatalog {
  defaultModel?: string;
  models: ExecutorModel[];
  efforts: string[];
  warning?: string;
}
export interface CodingSessionParams extends ExecutionSettings {
  connectionId?: string;
  provider: CodingProvider;
  projectDirectory: string;
  projectId?: string;
  taskId?: string;
  title?: string;
  access?: 'read-only' | 'workspace-write';
  /** Operator override for Codex repository checks; never a model tool parameter. */
  skipGitRepoCheck?: boolean;
  /** The session that spawned this one, when it was launched by another. */
  parentSessionId?: string;
}

export interface WorkspaceActivity {
  id: string;
  kind: 'chat' | 'workflow' | CodingProvider | 'coordinator';
  title: string;
  projectId: string;
  taskId: string;
  status: string;
  updatedAt: string;
  /** When the session began, where known. */
  createdAt?: string;
  summary: string;
  projectDirectory?: string;
  /** The session that spawned this one, when it was launched by another. */
  parentSessionId?: string;
}

/**
 * The dashboard's view of the work: a **task** is a top-level session and
 * everything it spawned (a coordinator's launches are tasks of their own).
 */
export type DashboardTaskState = 'running' | 'needs-input' | 'paused';

export interface DashboardSessionRef {
  id: string;
  title: string;
  kind: string;
  status: string;
  updatedAt: string;
}

/** A task the user paused, or that a server restart stopped while it ran. */
export interface TaskPauseRecord {
  sessionId: string;
  title: string;
  kind: string;
  projectId: string;
  taskId: string;
  pausedAt: string;
  reason: 'user' | 'restart';
  /** Its own latest message when it stopped, shortened. */
  summary?: string;
  /** What was running under it when it stopped, and where each stood. */
  stopped: Array<DashboardSessionRef & { lastReported?: string }>;
}

/** A quick status report on a task, written by the default connection's model. */
export interface TaskStatusReport {
  text: string;
  generatedAt: string;
  connection: string;
  model?: string;
}

export interface DashboardTask {
  id: string;
  title: string;
  kind: string;
  projectId: string;
  taskId: string;
  /** The top-level session's own status. */
  status: string;
  state: DashboardTaskState;
  lastActivityAt: string;
  createdAt?: string;
  /** Its latest assistant message, shortened. */
  summary: string;
  projectDirectory?: string;
  /** Sessions running under it now, newest activity first. */
  active: DashboardSessionRef[];
  pause?: TaskPauseRecord;
  report?: TaskStatusReport;
  /** The goal set on its top-level chat, if any. */
  goal?: Pick<ChatGoal, 'text' | 'state' | 'outcome' | 'stoppedAt'>;
}

export interface TimelineRow {
  id: string;
  title: string;
  kind: string;
  projectId: string;
  taskId: string;
  /** Its dashboard state, or the top-level session's status when it is neither running nor paused. */
  state: string;
  /** When it (or anything under it) was active: [start, end] in epoch ms. */
  spans: Array<[number, number]>;
  lastActivityAt: number;
  /** Upkeep the server started on its own (knowledge consolidation): out of the timeline unless asked for. */
  maintenance?: boolean;
  /** The session this reflection chat is about. */
  reflectionOf?: { id: string; title: string };
}

export interface TimelinePush {
  at: number;
  /** The repository's directory name. */
  repo: string;
  remote: string;
  branch: string;
  sha: string;
  subject?: string;
  deleted: boolean;
  /** The task whose sessions were working in that repository at the time, if one was. */
  taskId?: string;
  taskTitle?: string;
}

export interface TimelineLane {
  projectId: string;
  name: string;
  rows: TimelineRow[];
  pushes: TimelinePush[];
}

export interface DashboardTimeline {
  from: number;
  to: number;
  bucketMs: number;
  lanes: TimelineLane[];
}

export interface DashboardData {
  generatedAt: string;
  projects: Array<{ id: string; name: string; tasks: Array<{ id: string; name: string }> }>;
  running: DashboardTask[];
  paused: DashboardTask[];
  timeline: DashboardTimeline;
}

/**
 * A goal set on a top-level chat. While it is `on`, a native chat has the
 * `goal_met` / `goal_unreachable` tools and is reminded of it whenever it
 * stops; a Claude Code or Codex chat's goal is the CLI's own (`agent`).
 * Clearing a goal (the "off" state) removes it.
 */
export type GoalState = 'on' | 'paused' | 'aborted' | 'realized';

export interface ChatGoal {
  text: string;
  state: GoalState;
  setAt: string;
  updatedAt: string;
  /** How it was met, or what blocks it (from goal_met / goal_unreachable), or why it was paused. */
  outcome?: string;
  /** Someone stopped the chat mid-turn: no reminders until its next turn starts. */
  stoppedAt?: string;
  /** Reminders sent so far. */
  reminders: number;
  /** Reminders in a row answered without a single tool call. */
  idleReminders: number;
  /** Turns in a row that failed while the goal was on. */
  failedTurns: number;
  /** The CLI whose own `/goal` carries it, on a Claude Code or Codex chat. Absent where the server keeps the goal (native, Mistral Agents). */
  agent?: CodingProvider;
}

/** The coding agents whose chats take a goal: Claude Code's `/goal`, Codex's thread goal, and one the server keeps for Mistral Agents. */
export const GOAL_AGENTS = ['claude-code', 'codex', 'mistral-agents'] as const;
export type GoalAgent = (typeof GOAL_AGENTS)[number];

/**
 * Whether a coding agent's chat takes a goal. Antigravity has none, and a
 * reminder loop of ours would be a second driver on a vendor's agent, so its
 * chats offer no goal at all.
 */
export function codingAgentHasGoal(agent: unknown): agent is GoalAgent {
  return typeof agent === 'string' && (GOAL_AGENTS as readonly string[]).includes(agent);
}

/** A change to a goal: `start` and `edit` ask for its text, `off` clears it. */
export type GoalMove = 'start' | 'edit' | GoalState | 'off';

/**
 * The moves open from a goal's state. A native chat: none yet → start; on →
 * edit, pause, realized, abort; paused → resume (on), edit, abort; ended →
 * back on. Claude Code's `/goal` is only set and cleared: the CLI ends it
 * itself once a check of the condition passes. Codex's thread goal can be
 * paused, resumed and marked complete, but has no abort. Mistral Agents' is
 * the server's and moves as a native chat's. Every goal can be cleared.
 */
export function goalMoves(goal: Pick<ChatGoal, 'state'> | null, agent?: CodingProvider): GoalMove[] {
  if (agent && !codingAgentHasGoal(agent)) return [];
  if (!goal) return ['start'];
  if (agent === 'claude-code') return goal.state === 'on' ? ['edit', 'off'] : ['on', 'off'];
  const abort: GoalMove[] = agent === 'codex' ? [] : ['aborted'];
  switch (goal.state) {
    case 'on':
      return ['edit', 'paused', 'realized', ...abort, 'off'];
    case 'paused':
      return ['on', 'edit', ...abort, 'off'];
    default:
      return ['on', 'off'];
  }
}

/** What a goal does on this kind of chat, in one sentence for a goal panel. */
export function goalDescription(agent?: CodingProvider): string {
  if (agent && !codingAgentHasGoal(agent)) return `${agentName(agent)} has no goal to set.`;
  if (agent === 'claude-code') {
    return 'Sent to Claude Code as /goal: after each turn a check of the condition decides whether it may stop, and the goal ends itself once the check passes. Clear sends /goal clear.';
  }
  if (agent === 'codex') {
    return "Set as Codex's own thread goal: while it is on, Codex starts its next turn by itself whenever one ends, and marks the goal complete or blocked itself. Pause, resume and clear take effect at once, even mid-turn.";
  }
  if (agent === 'mistral-agents') {
    return 'Kept by Syndatis, since Vibe offers no way to set its own from outside: while the goal is on, Vibe is sent back to work whenever it stops, and ends the goal with goal_met, or goal_unreachable for a hard blocker. A goal set or changed mid-turn is taken up once that turn ends.';
  }
  return 'While the goal is on, the chat is reminded of it whenever it stops, and makes its own decisions rather than asking you. It ends the goal with goal_met, or goal_unreachable for a hard blocker.';
}

/** A goal's state as the clients word it: an `on` goal held after a stop reads "on hold". */
export function goalStateLabel(goal: Pick<ChatGoal, 'state' | 'stoppedAt'>): string {
  return goal.state === 'on' && goal.stoppedAt ? 'on hold' : goal.state;
}

/** Whether a provider name is one of the coding agents (Claude Code, Codex, Antigravity, Mistral Agents). */
export function isCodingProvider(provider: unknown): provider is CodingProvider {
  return typeof provider === 'string' && (CODING_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * The coding agent whose goal a chat's goal is, from its snapshot metadata;
 * undefined for a native chat and for an agent with no goal (use
 * `isCodingProvider` on `externalProvider` to find the agent itself).
 */
export function goalAgentOf(metadata: Record<string, unknown> | undefined): GoalAgent | undefined {
  const provider = metadata?.externalProvider;
  return codingAgentHasGoal(provider) ? provider : undefined;
}

/** Whether a chat can carry a goal: a native chat (no external provider) or an agent that has one. */
export function chatHasGoal(metadata: Record<string, unknown> | undefined): boolean {
  const provider = metadata?.externalProvider;
  return !provider || codingAgentHasGoal(provider);
}

/** The CLI behind an agent connection, as the user knows it. */
export function agentName(provider: string | undefined): string {
  switch (provider) {
    case 'claude-code': return 'Claude Code';
    case 'codex': return 'Codex';
    case 'antigravity': return 'Antigravity';
    case 'mistral-agents': return 'Mistral Agents';
    default: return provider ?? '';
  }
}

/** What a model picker calls the agent's own choice: every agent is a CLI and picks its model itself. */
export function agentDefaultLabel(_provider: string | undefined): string {
  return 'CLI default';
}

/** An effort level as the pickers name it. */
export function effortLabel(effort: string): string {
  return effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1);
}
