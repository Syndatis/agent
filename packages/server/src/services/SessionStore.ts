import { Database } from 'sqlite';

/**
 * Persistent row for a workflow execution. Every active native workflow
 * session that the server is running has one of these. On restart, rows
 * with status 'running', 'paused', or 'interrupted' that carry a
 * non-null `agentSnapshot` are candidates for full resume (the snapshot
 * is the StateMachineAgent's toJSON output captured as the run
 * progressed). Completed/errored rows are kept around so the desktop
 * sidebar can show them as historical sessions.
 */
export interface WorkflowExecutionRow {
  executionId: string;
  workflowPath: string;
  params: string;              // JSON-encoded
  status: 'running' | 'paused' | 'completed' | 'error' | 'interrupted';
  currentState?: string | null;
  result?: string | null;      // JSON-encoded
  error?: string | null;
  startTime: string;           // ISO-8601
  endTime?: string | null;     // ISO-8601
  /**
   * Serialized StateMachineAgent state (agent.toJSON()). Refreshed on
   * each state transition and on interrupt. Resume reads this back via
   * agent.fromJSON. Null while the execution has not yet captured a
   * first state-change (very brief window at startup).
   */
  agentSnapshot?: string | null;
  /**
   * Connection id used to bootstrap the executor for this run. Stored
   * so a server-restart resume can rebuild the executor from the same
   * connection without depending on whatever the manager's default
   * happens to be at restart time.
   */
  connectionId?: string | null;
  executionSettings?: string | null;
  /** Short human-friendly label for the sidebar (auto-generated). */
  title?: string | null;
  updatedAt?: string | null;   // ISO-8601 — set every time the row is touched
  /**
   * Opt-in transcript logging: when true the execution appends every
   * instrumentation event to ~/.synagent/logs/<executionId>/transcript.jsonl.
   * Persisted so a server-restart resume keeps logging to the same file.
   */
  logToFile?: boolean | null;
  /** The project and task this run is filed under; see the workspace registry. */
  projectId?: string | null;
  taskId?: string | null;
  /** The session that launched this run, when a chat spawned it. */
  parentSessionId?: string | null;
  /**
   * Set when the run was launched from inside a turn: the TODO list of the
   * run that launched it. Such a run is a delegate for as long as it exists,
   * also after a restart, whether or not its assignment was ever written
   * (`WorkflowManager.todoRunFor`). Written once, never erased.
   */
  todoDelegate?: string | null;
}

/** Compact summary returned by `listRecentWorkflows`, mirroring `RecentChatSummary`. */
export interface RecentWorkflowSummary {
  summary?: string;
  executionId: string;
  workflowPath: string;
  status: WorkflowExecutionRow['status'];
  title?: string | null;
  currentState?: string | null;
  startTime: string;
  updatedAt?: string | null;
  /** The project and task the run is filed under; absent on older rows. */
  projectId?: string | null;
  taskId?: string | null;
  /** The session that launched this run, when a chat spawned it. */
  parentSessionId?: string | null;
}

/**
 * Persistent row for an external agent session (Claude Code, OpenCode).
 * The server does not replay their message history — it only stores the
 * pointer (sdkSessionId) so the respective SDK's resume functionality
 * can be used on the next executeCommand call.
 */
export interface ExternalSessionRow {
  instanceId: string;
  agentId: string;
  agentType: 'claude-code' | 'opencode';
  sdkSessionId?: string | null;
  baseOptions?: string | null; // JSON-encoded
  createdAt: string;           // ISO-8601
  lastActivity: string;        // ISO-8601
}

/**
 * Session store backed by the same SQLite database that holds API keys.
 * Creates and owns three tables:
 *  - workflow_executions   (native, full snapshot)
 *  - external_sessions     (claude-code / opencode, pointer only)
 */
export class SessionStore {
  constructor(private db: Database) {}

  public async initialize(): Promise<void> {
    // Phase 1: tables. CREATE TABLE IF NOT EXISTS is a no-op against
    // an old DB even if columns have been added in newer code — the
    // missing columns are filled in by the ALTER TABLE phase below.
    // Indexes that reference columns added later MUST wait until
    // after the ALTERs run, otherwise opening an old DB throws
    // "no such column: updated_at".
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_executions (
        execution_id   TEXT PRIMARY KEY,
        workflow_path  TEXT NOT NULL,
        params         TEXT NOT NULL,
        status         TEXT NOT NULL,
        current_state  TEXT,
        result         TEXT,
        error          TEXT,
        start_time     TEXT NOT NULL,
        end_time       TEXT,
        agent_snapshot TEXT,
        connection_id  TEXT,
        title          TEXT,
        updated_at     TEXT,
        log_to_file    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_executions_status
        ON workflow_executions(status);

      CREATE TABLE IF NOT EXISTS external_sessions (
        instance_id      TEXT PRIMARY KEY,
        agent_id         TEXT NOT NULL,
        agent_type       TEXT NOT NULL,
        sdk_session_id   TEXT,
        base_options     TEXT,
        created_at       TEXT NOT NULL,
        last_activity    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_external_sessions_agent_id
        ON external_sessions(agent_id);
    `);

    // Phase 2: forward-compatible migrations. Each ALTER is wrapped
    // because SQLite throws "duplicate column" rather than a no-op
    // when the column already exists. Failures other than that are
    // logged but swallowed so initialize() stays idempotent.
    for (const stmt of [
      `ALTER TABLE workflow_executions ADD COLUMN agent_snapshot TEXT`,
      `ALTER TABLE workflow_executions ADD COLUMN connection_id  TEXT`,
      `ALTER TABLE workflow_executions ADD COLUMN title          TEXT`,
      `ALTER TABLE workflow_executions ADD COLUMN updated_at     TEXT`,
      `ALTER TABLE workflow_executions ADD COLUMN log_to_file    INTEGER`,
      `ALTER TABLE workflow_executions ADD COLUMN execution_settings TEXT`,
      // A workflow run belongs to a project and task like any other session;
      // without these its history cannot be grouped with the chats.
      `ALTER TABLE workflow_executions ADD COLUMN project_id     TEXT`,
      `ALTER TABLE workflow_executions ADD COLUMN task_id        TEXT`,
      // The session that launched this run (a chat's workspace_launch), so
      // the history groups a run under the chat that started it.
      `ALTER TABLE workflow_executions ADD COLUMN parent_session_id TEXT`,
      // The TODO list of the run that launched this one from inside its
      // turn: what makes the run a delegate, kept with it across a restart.
      `ALTER TABLE workflow_executions ADD COLUMN todo_delegate TEXT`,
    ]) {
      try {
        await this.db.exec(stmt);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/duplicate column/i.test(msg)) {
          console.warn('[SessionStore] migration step failed:', msg);
        }
      }
    }

    // Phase 3: indexes that depend on columns added in phase 2. Must
    // be after the ALTERs so the column exists; wrapped in try/catch
    // so a re-run is a no-op.
    try {
      await this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_workflow_executions_updated_at
           ON workflow_executions(updated_at DESC)`,
      );
    } catch (err) {
      console.warn('[SessionStore] updated_at index creation failed:', err);
    }
  }

  // -------------------------------------------------------------------------
  // Workflow executions
  // -------------------------------------------------------------------------

  public async upsertWorkflow(row: WorkflowExecutionRow): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO workflow_executions
         (execution_id, workflow_path, params, status, current_state, result, error,
          start_time, end_time, agent_snapshot, connection_id, title, updated_at, log_to_file,
          project_id, task_id, execution_settings, parent_session_id, todo_delegate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(execution_id) DO UPDATE SET
         workflow_path  = excluded.workflow_path,
         params         = excluded.params,
         status         = excluded.status,
         current_state  = excluded.current_state,
         result         = excluded.result,
         error          = excluded.error,
         start_time     = excluded.start_time,
         end_time       = excluded.end_time,
         agent_snapshot = excluded.agent_snapshot,
         connection_id  = excluded.connection_id,
         execution_settings = COALESCE(excluded.execution_settings, workflow_executions.execution_settings),
         title          = excluded.title,
         updated_at     = excluded.updated_at,
         log_to_file    = excluded.log_to_file,
         -- A later write that does not carry the scope must not erase it:
         -- most updates are status/snapshot refreshes from the run itself.
         project_id     = COALESCE(excluded.project_id, workflow_executions.project_id),
         task_id        = COALESCE(excluded.task_id, workflow_executions.task_id),
         parent_session_id = COALESCE(excluded.parent_session_id, workflow_executions.parent_session_id),
         -- What the row was first written with stands: a later write neither erases nor changes it.
         todo_delegate  = COALESCE(workflow_executions.todo_delegate, excluded.todo_delegate)`,
      row.executionId,
      row.workflowPath,
      row.params,
      row.status,
      row.currentState ?? null,
      row.result ?? null,
      row.error ?? null,
      row.startTime,
      row.endTime ?? null,
      row.agentSnapshot ?? null,
      row.connectionId ?? null,
      row.title ?? null,
      row.updatedAt ?? now,
      row.logToFile ? 1 : 0,
      row.projectId ?? null,
      row.taskId ?? null,
      row.executionSettings ?? null,
      row.parentSessionId ?? null,
      row.todoDelegate ?? null,
    );
  }

  public async updateWorkflowStatus(
    executionId: string,
    fields: Partial<Pick<WorkflowExecutionRow,
      'status' | 'currentState' | 'result' | 'error' | 'endTime' | 'agentSnapshot' | 'title'>>,
  ): Promise<void> {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (fields.status !== undefined)        { sets.push('status = ?');         values.push(fields.status); }
    if (fields.currentState !== undefined)  { sets.push('current_state = ?');  values.push(fields.currentState); }
    if (fields.result !== undefined)        { sets.push('result = ?');         values.push(fields.result); }
    if (fields.error !== undefined)         { sets.push('error = ?');          values.push(fields.error); }
    if (fields.endTime !== undefined)       { sets.push('end_time = ?');       values.push(fields.endTime); }
    if (fields.agentSnapshot !== undefined) { sets.push('agent_snapshot = ?'); values.push(fields.agentSnapshot); }
    if (fields.title !== undefined)         { sets.push('title = ?');          values.push(fields.title); }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(executionId);
    await this.db.run(
      `UPDATE workflow_executions SET ${sets.join(', ')} WHERE execution_id = ?`,
      ...values,
    );
  }

  /**
   * Persist the latest agent.toJSON() snapshot for a running workflow.
   * Called on each state-change event and on cancel, so a server restart
   * can rebuild the StateMachineAgent at (or very close to) the state
   * it was in when the process went away.
   */
  public async setWorkflowAgentSnapshot(executionId: string, snapshot: string): Promise<void> {
    await this.db.run(
      `UPDATE workflow_executions SET agent_snapshot = ?, updated_at = ? WHERE execution_id = ?`,
      snapshot,
      new Date().toISOString(),
      executionId,
    );
  }

  public async setWorkflowTitle(executionId: string, title: string): Promise<void> {
    await this.db.run(
      `UPDATE workflow_executions SET title = ?, updated_at = ? WHERE execution_id = ?`,
      title,
      new Date().toISOString(),
      executionId,
    );
  }

  public async getWorkflow(executionId: string): Promise<WorkflowExecutionRow | null> {
    const row = await this.db.get<any>(
      `SELECT * FROM workflow_executions WHERE execution_id = ?`,
      executionId,
    );
    return row ? this.mapWorkflowRow(row) : null;
  }

  public async listIncompleteWorkflows(): Promise<WorkflowExecutionRow[]> {
    const rows = await this.db.all<any[]>(
      `SELECT * FROM workflow_executions WHERE status IN ('running','paused','interrupted') ORDER BY start_time ASC`,
    );
    return rows.map(r => this.mapWorkflowRow(r));
  }

  /**
   * Recent workflows for the sidebar, newest first. Includes ALL
   * statuses so historical (completed/error) runs appear too — this
   * is the view the user uses to revisit a past optimization
   * iteration. Ordered by updated_at when available (so cancel/state
   * activity bumps the row), falling back to start_time for legacy
   * rows that pre-date the updated_at column.
   */
  public async listRecentWorkflows(limit: number = 50): Promise<RecentWorkflowSummary[]> {
    const capped = Math.min(Math.max(1, limit), 200);
    const rows = await this.db.all<any[]>(
      // Exclude chat-internal workflow runs (attached-workflow tools, which
      // carry a `chat:<id>` title). Their rows are kept for chat restore but
      // must not clutter the workflow-history sidebar.
      `SELECT execution_id, workflow_path, status, current_state, title, start_time, updated_at,
              substr(COALESCE(error, result, ''), 1, 1200) AS summary,
              project_id, task_id, parent_session_id
         FROM workflow_executions
         WHERE title IS NULL OR title NOT LIKE 'chat:%'
         ORDER BY COALESCE(updated_at, start_time) DESC
         LIMIT ?`,
      capped,
    );
    return rows.map((r) => ({
      summary: r.summary,
      executionId:  r.execution_id,
      workflowPath: r.workflow_path,
      status:       r.status,
      currentState: r.current_state ?? null,
      title:        r.title ?? null,
      startTime:    r.start_time,
      updatedAt:    r.updated_at ?? null,
      projectId:    r.project_id ?? null,
      taskId:       r.task_id ?? null,
      parentSessionId: r.parent_session_id ?? null,
    }));
  }

  public async listCompletions(since: string): Promise<Array<{ id: string; title: string; workflowPath: string; parentSessionId?: string; finishedAt: string; error: boolean }>> {
    const rows = await this.db.all<Array<{ id: string; title: string; workflowPath: string; parentSessionId?: string; finishedAt: string; error: number }>>(
      "SELECT execution_id AS id, COALESCE(title, workflow_path) AS title, workflow_path AS workflowPath, " +
      "parent_session_id AS parentSessionId, end_time AS finishedAt, status = 'error' AS error " +
      "FROM workflow_executions WHERE status IN ('completed','error') AND end_time >= ? AND (title IS NULL OR title NOT LIKE 'chat:%')",
      since,
    );
    return rows.map((row) => ({ ...row, error: Boolean(row.error) }));
  }

  public async deleteWorkflow(executionId: string): Promise<void> {
    await this.db.run(`DELETE FROM workflow_executions WHERE execution_id = ?`, executionId);
  }

  private mapWorkflowRow(r: any): WorkflowExecutionRow {
    return {
      executionId:   r.execution_id,
      workflowPath:  r.workflow_path,
      params:        r.params,
      status:        r.status,
      currentState:  r.current_state,
      result:        r.result,
      error:         r.error,
      startTime:     r.start_time,
      endTime:       r.end_time,
      agentSnapshot: r.agent_snapshot ?? null,
      connectionId:  r.connection_id ?? null,
      executionSettings: r.execution_settings ?? null,
      title:         r.title ?? null,
      updatedAt:     r.updated_at ?? null,
      logToFile:     r.log_to_file === 1,
      projectId:     r.project_id ?? null,
      taskId:        r.task_id ?? null,
      parentSessionId: r.parent_session_id ?? null,
      todoDelegate:  r.todo_delegate ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // External sessions (claude-code / opencode)
  // -------------------------------------------------------------------------

  public async upsertExternalSession(row: ExternalSessionRow): Promise<void> {
    await this.db.run(
      `INSERT INTO external_sessions
         (instance_id, agent_id, agent_type, sdk_session_id, base_options, created_at, last_activity)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(instance_id) DO UPDATE SET
         sdk_session_id = excluded.sdk_session_id,
         base_options   = excluded.base_options,
         last_activity  = excluded.last_activity`,
      row.instanceId,
      row.agentId,
      row.agentType,
      row.sdkSessionId ?? null,
      row.baseOptions ?? null,
      row.createdAt,
      row.lastActivity,
    );
  }

  public async touchExternalSession(
    instanceId: string,
    sdkSessionId: string | undefined,
    lastActivity: string,
  ): Promise<void> {
    if (sdkSessionId !== undefined) {
      await this.db.run(
        `UPDATE external_sessions SET sdk_session_id = ?, last_activity = ? WHERE instance_id = ?`,
        sdkSessionId,
        lastActivity,
        instanceId,
      );
    } else {
      await this.db.run(
        `UPDATE external_sessions SET last_activity = ? WHERE instance_id = ?`,
        lastActivity,
        instanceId,
      );
    }
  }

  public async getExternalSession(instanceId: string): Promise<ExternalSessionRow | null> {
    const row = await this.db.get<any>(
      `SELECT * FROM external_sessions WHERE instance_id = ?`,
      instanceId,
    );
    return row ? this.mapExternalRow(row) : null;
  }

  public async listExternalSessionsByAgent(agentId: string): Promise<ExternalSessionRow[]> {
    const rows = await this.db.all<any[]>(
      `SELECT * FROM external_sessions WHERE agent_id = ? ORDER BY last_activity DESC`,
      agentId,
    );
    return rows.map(r => this.mapExternalRow(r));
  }

  public async listExternalSessionsByType(
    agentType: 'claude-code' | 'opencode',
  ): Promise<ExternalSessionRow[]> {
    const rows = await this.db.all<any[]>(
      `SELECT * FROM external_sessions WHERE agent_type = ? ORDER BY last_activity DESC`,
      agentType,
    );
    return rows.map(r => this.mapExternalRow(r));
  }

  public async deleteExternalSession(instanceId: string): Promise<void> {
    await this.db.run(`DELETE FROM external_sessions WHERE instance_id = ?`, instanceId);
  }

  private mapExternalRow(r: any): ExternalSessionRow {
    return {
      instanceId:   r.instance_id,
      agentId:      r.agent_id,
      agentType:    r.agent_type,
      sdkSessionId: r.sdk_session_id,
      baseOptions:  r.base_options,
      createdAt:    r.created_at,
      lastActivity: r.last_activity,
    };
  }
}

export default SessionStore;
