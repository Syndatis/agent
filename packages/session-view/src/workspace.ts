export type WorkStatus = 'planned' | 'active' | 'blocked' | 'done';

export interface WorkStatusFields {
  status?: WorkStatus;
  statusNote?: string;
  nextStep?: string;
}

export type CodingProvider = 'claude-code' | 'codex';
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
 * A goal set on a top-level chat. While it is `on`, the chat has the
 * `goal_met` / `goal_unreachable` tools and is reminded of it whenever it
 * stops. Clearing a goal (the "off" state) removes it.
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
}
