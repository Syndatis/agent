import * as path from 'path';

import { FileService } from '@syndatis-agent/core/services';
import { Database, open } from 'sqlite';
import sqlite3 from 'sqlite3';

export interface ChatHistoryRecord {
  sessionId: string;
  modelName?: string;
  endpoint?: string;
  systemPrompt?: string;
  title?: string;
  agentConfig?: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  /**
   * Serialized SSE event log (see instrumentation/event-log.ts). The full
   * ordered transcript tree, replayed deterministically on resume. Optional
   * so legacy rows and non-chat writers are unaffected.
   */
  eventLog?: string | null;
  /**
   * The EXECUTOR's wire history (`executor.getMessages()`), as it stands
   * after any compaction this turn.
   *
   * Distinct from `messages`, which is the display transcript and is
   * append-only by design — the user expects to scroll their whole
   * conversation. Rebuilding the executor from that transcript on resume
   * throws away every compaction the session ever did, so a long chat comes
   * back at its full uncompacted size and cannot fit its own window.
   * Optional: rows written before this column fall back to the rebuild.
   */
  executorMessages?: Array<Record<string, unknown>> | null;
  /**
   * The project and task this chat is filed under (see the workspace
   * registry). Columns rather than agent_config fields: grouping the sessions
   * tree is a primary access path, and a chat can be moved to another task
   * after it was created, which its creation payload should not be rewritten for.
   */
  projectId?: string;
  taskId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface RecentChatSummary {
  sessionId: string;
  modelName?: string;
  systemPrompt?: string;
  title?: string;
  createdAt: string;
  updatedAt?: string;
  /** The DIRECTORY the chat ran in (agent_config.projectDirectory) — not its project. */
  projectDirectory?: string;
  /** The project and task it is filed under; absent on rows predating them. */
  projectId?: string;
  taskId?: string;
}

/**
 * Persistent chat history store backed by sqlite.
 *
 * Ported from electron-app's lib/database/chatHistory.ts but keeps a
 * long-lived database connection rather than open/close per call. The
 * table layout is preserved exactly so the electron-app's existing
 * chat_history.db can be read by this implementation without migration.
 */
export class ChatHistoryStore {
  private db: Database | undefined;
  private readonly dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? path.join(FileService.getSynagentDir(), 'chat_history.db');
  }

  async initialize(): Promise<void> {
    if (this.db) return;
    this.db = await open({ filename: this.dbPath, driver: sqlite3.Database });
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        model_name TEXT,
        endpoint TEXT,
        system_prompt TEXT,
        agent_config TEXT,
        message_history TEXT NOT NULL,
        event_log TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_session_id ON chat_history (session_id);
      CREATE INDEX IF NOT EXISTS idx_timestamp ON chat_history (created_at);
    `);
    // Lightweight migration: add `title` / `event_log` columns if an older
    // db lacks them. SQLite has no IF NOT EXISTS for ADD COLUMN, so we probe
    // PRAGMA table_info first.
    const cols = await this.db.all<Array<{ name: string }>>(
      `PRAGMA table_info(chat_history)`,
    );
    if (!cols.some((c) => c.name === 'title')) {
      await this.db.exec(`ALTER TABLE chat_history ADD COLUMN title TEXT`);
    }
    if (!cols.some((c) => c.name === 'executor_history')) {
      await this.db.exec(`ALTER TABLE chat_history ADD COLUMN executor_history TEXT`);
    }
    if (!cols.some((c) => c.name === 'event_log')) {
      await this.db.exec(`ALTER TABLE chat_history ADD COLUMN event_log TEXT`);
    }
    if (!cols.some((c) => c.name === 'project_id')) {
      await this.db.exec(`ALTER TABLE chat_history ADD COLUMN project_id TEXT`);
    }
    if (!cols.some((c) => c.name === 'task_id')) {
      await this.db.exec(`ALTER TABLE chat_history ADD COLUMN task_id TEXT`);
    }
    await this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_chat_scope ON chat_history (project_id, task_id)`,
    );
  }

  private assertReady(): Database {
    if (!this.db) {
      throw new Error('ChatHistoryStore not initialized. Call initialize() first.');
    }
    return this.db;
  }

  /**
   * Insert a new row when an agent_config is supplied (session creation),
   * or update the latest row's message_history when it is not (follow-up
   * turns). Matches the ported electron-app semantics.
   */
  async write(record: ChatHistoryRecord): Promise<void> {
    const db = this.assertReady();
    const messages = JSON.stringify(
      (record.messages ?? []).filter((m: any) => m?.role !== 'step'),
    );
    // `undefined` means "this writer has no opinion" — leave the stored value
    // alone. `null` means "explicitly clear it".
    const executorHistory =
      record.executorMessages === undefined
        ? undefined
        : record.executorMessages === null
          ? null
          : JSON.stringify(record.executorMessages);

    await db.run('BEGIN TRANSACTION');
    try {
      if (record.agentConfig) {
        await db.run(
          `INSERT INTO chat_history (
            session_id, model_name, endpoint, system_prompt, title, agent_config, message_history,
            event_log, executor_history, project_id, task_id, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            STRFTIME('%Y-%m-%d %H:%M:%f', 'now'),
            STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
          )`,
          [
            record.sessionId,
            record.modelName ?? null,
            record.endpoint ?? null,
            record.systemPrompt ?? null,
            record.title ?? null,
            JSON.stringify(record.agentConfig),
            messages,
            record.eventLog ?? null,
            executorHistory ?? null,
            record.projectId ?? null,
            record.taskId ?? null,
          ],
        );
      } else if (record.eventLog !== undefined) {
        // Follow-up turn: refresh both the transcript and its event log so
        // the persisted tree stays in lockstep with the messages.
        await db.run(
          `UPDATE chat_history
             SET message_history = ?, event_log = ?,
                 executor_history = COALESCE(?, executor_history),
                 updated_at = STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
           WHERE id = (
             SELECT id FROM chat_history
             WHERE session_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT 1
           )`,
          [messages, record.eventLog, executorHistory ?? null, record.sessionId],
        );
      } else {
        await db.run(
          `UPDATE chat_history
             SET message_history = ?,
                 executor_history = COALESCE(?, executor_history),
                 updated_at = STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
           WHERE id = (
             SELECT id FROM chat_history
             WHERE session_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT 1
           )`,
          [messages, executorHistory ?? null, record.sessionId],
        );
      }
      await db.run('COMMIT');
    } catch (err) {
      await db.run('ROLLBACK');
      throw err;
    }
  }

  /**
   * Update just the title column for the latest row of a session.
   * Used by the title-generation endpoint after an LLM-derived
   * summary; doesn't touch the message history.
   */
  async setTitle(sessionId: string, title: string): Promise<void> {
    const db = this.assertReady();
    await db.run(
      `UPDATE chat_history
         SET title = ?, updated_at = STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
       WHERE id = (
         SELECT id FROM chat_history
         WHERE session_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1
       )`,
      [title, sessionId],
    );
  }

  /**
   * File a chat under another task. Used when the user moves it, and when a
   * task or project is deleted: its knowledge goes, but its conversations are
   * re-filed rather than destroyed.
   */
  async setScope(sessionId: string, scope: { projectId: string; taskId: string }): Promise<void> {
    const db = this.assertReady();
    await db.run(
      `UPDATE chat_history
         SET project_id = ?, task_id = ?, updated_at = STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
       WHERE session_id = ?`,
      [scope.projectId, scope.taskId, sessionId],
    );
  }

  /**
   * Re-file every chat of the named tasks (or whole projects) onto one task.
   * Returns how many rows moved.
   */
  async reassignScope(
    from: { projectIds?: string[]; taskIds?: string[] },
    to: { projectId: string; taskId: string },
  ): Promise<number> {
    const db = this.assertReady();
    const clauses: string[] = [];
    const params: string[] = [to.projectId, to.taskId];
    if (from.projectIds?.length) {
      clauses.push(`project_id IN (${from.projectIds.map(() => '?').join(',')})`);
      params.push(...from.projectIds);
    }
    if (from.taskIds?.length) {
      clauses.push(`task_id IN (${from.taskIds.map(() => '?').join(',')})`);
      params.push(...from.taskIds);
    }
    if (clauses.length === 0) return 0;
    const res = await db.run(
      `UPDATE chat_history
         SET project_id = ?, task_id = ?, updated_at = STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
       WHERE ${clauses.join(' OR ')}`,
      params,
    );
    return (res as { changes?: number } | undefined)?.changes ?? 0;
  }

  /** Remove every persisted row for a chat session. Returns rows deleted. */
  async deleteChat(sessionId: string): Promise<number> {
    const db = this.assertReady();
    const res = await db.run(`DELETE FROM chat_history WHERE session_id = ?`, [sessionId]);
    return (res as { changes?: number } | undefined)?.changes ?? 0;
  }

  async getHistory(
    sessionId: string,
  ): Promise<{
    messages: Array<Record<string, unknown>>;
    agentConfig: Record<string, unknown> | null;
    title?: string;
    eventLog?: string;
    /**
     * The executor's own history as last persisted, post-compaction.
     * `undefined` for rows written before the column existed — the caller
     * then falls back to rebuilding the wire shape from `messages`.
     */
    executorMessages?: Array<Record<string, unknown>>;
    projectId?: string;
    taskId?: string;
  }> {
    const db = this.assertReady();
    const row = await db.get<{
      message_history: string;
      agent_config: string | null;
      title: string | null;
      event_log: string | null;
      executor_history: string | null;
      project_id: string | null;
      task_id: string | null;
    }>(
      `SELECT message_history, agent_config, title, event_log, executor_history,
              project_id, task_id FROM chat_history
         WHERE session_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      sessionId,
    );
    if (!row) {
      return { messages: [], agentConfig: null };
    }
    let agentConfig: Record<string, unknown> | null = null;
    if (row.agent_config) {
      try {
        agentConfig = JSON.parse(row.agent_config);
      } catch (err) {
        console.error('[ChatHistoryStore] Failed to parse agent_config:', err);
      }
    }
    let messages: Array<Record<string, unknown>> = [];
    try {
      messages = JSON.parse(row.message_history);
    } catch (err) {
      console.error('[ChatHistoryStore] Failed to parse message_history:', err);
    }
    let executorMessages: Array<Record<string, unknown>> | undefined;
    if (row.executor_history) {
      try {
        const parsed = JSON.parse(row.executor_history);
        if (Array.isArray(parsed) && parsed.length > 0) executorMessages = parsed;
      } catch (err) {
        // Fall back to rebuilding from the transcript rather than resuming
        // with nothing.
        console.error('[ChatHistoryStore] Failed to parse executor_history:', err);
      }
    }
    return {
      messages,
      agentConfig,
      title: row.title ?? undefined,
      eventLog: row.event_log ?? undefined,
      executorMessages,
      projectId: row.project_id ?? undefined,
      taskId: row.task_id ?? undefined,
    };
  }

  async listRecent(limit: number = 10): Promise<RecentChatSummary[]> {
    const db = this.assertReady();
    // The sessions tree lists every chat grouped by project and task, so this
    // cap is the hard ceiling on visible history — a chat past it is simply
    // absent, with nothing to say why. It was 200 while the view showed one
    // directory's chats.
    const capped = Math.min(Math.max(1, limit), 2000);
    const rows = await db.all<Array<{
      session_id: string;
      model_name: string | null;
      system_prompt: string | null;
      title: string | null;
      created_at: string;
      updated_at: string;
      agent_config: string | null;
      project_id: string | null;
      task_id: string | null;
    }>>(
      `WITH ranked AS (
         SELECT id, session_id, model_name, system_prompt, title, created_at,
                updated_at, agent_config, project_id, task_id,
                ROW_NUMBER() OVER (
                  PARTITION BY session_id
                  ORDER BY updated_at DESC, id DESC
                ) AS session_rank
           FROM chat_history
       )
       SELECT session_id, model_name, system_prompt, title, created_at,
              updated_at, agent_config, project_id, task_id
         FROM ranked
         WHERE session_rank = 1
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      capped,
    );
    return rows.map((r) => ({
      sessionId: r.session_id,
      modelName: r.model_name ?? undefined,
      systemPrompt: r.system_prompt ?? undefined,
      title: r.title ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      projectDirectory: projectDirectoryOf(r.agent_config),
      projectId: r.project_id ?? undefined,
      taskId: r.task_id ?? undefined,
    }));
  }

  async close(): Promise<void> {
    if (this.db) {
      await this.db.close();
      this.db = undefined;
    }
  }
}

/** Pull `projectDirectory` out of a persisted agent_config JSON blob. */
function projectDirectoryOf(agentConfig: string | null): string | undefined {
  if (!agentConfig) return undefined;
  try {
    const cfg = JSON.parse(agentConfig) as { projectDirectory?: unknown };
    return typeof cfg.projectDirectory === 'string' ? cfg.projectDirectory : undefined;
  } catch {
    return undefined;
  }
}
