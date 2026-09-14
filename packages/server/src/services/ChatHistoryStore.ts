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
  createdAt?: string;
  updatedAt?: string;
}

export interface RecentChatSummary {
  sessionId: string;
  modelName?: string;
  systemPrompt?: string;
  title?: string;
  createdAt: string;
  /** The project the chat ran in (agent_config.projectDirectory), for scoping. */
  projectDirectory?: string;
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
            event_log, executor_history, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?,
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
  }> {
    const db = this.assertReady();
    const row = await db.get<{
      message_history: string;
      agent_config: string | null;
      title: string | null;
      event_log: string | null;
      executor_history: string | null;
    }>(
      `SELECT message_history, agent_config, title, event_log, executor_history FROM chat_history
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
    };
  }

  async listRecent(limit: number = 10): Promise<RecentChatSummary[]> {
    const db = this.assertReady();
    const capped = Math.min(Math.max(1, limit), 200);
    const rows = await db.all<Array<{
      session_id: string;
      model_name: string | null;
      system_prompt: string | null;
      title: string | null;
      created_at: string;
      updated_at: string;
      agent_config: string | null;
    }>>(
      `WITH ranked AS (
         SELECT id, session_id, model_name, system_prompt, title, created_at,
                updated_at, agent_config,
                ROW_NUMBER() OVER (
                  PARTITION BY session_id
                  ORDER BY updated_at DESC, id DESC
                ) AS session_rank
           FROM chat_history
       )
       SELECT session_id, model_name, system_prompt, title, created_at,
              updated_at, agent_config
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
      projectDirectory: projectDirectoryOf(r.agent_config),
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
