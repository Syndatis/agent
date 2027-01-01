import * as path from 'path';

import { FileService } from '@syndatis-agent/core/services';
import type { ChatGoal, SessionInfo, WorkspaceActivity } from '@syndatis-agent/session-view';
import { Database, open } from 'sqlite';
import sqlite3 from 'sqlite3';

import { decodeEventLog, type BufferedEvent, type SessionWireEvent } from '../instrumentation/event-log.js';
import type { OutlineFilter } from '../sessions/replay-outline.js';

import { completionEvent, type CompletionState, type SessionCompletion } from './session-completions.js';
import { storedTimeIso } from './sqlite-time.js';

/** SQLite's current time, as every row of chat_history stores it: UTC, no zone (see sqlite-time.ts). */
const NOW = `STRFTIME('%Y-%m-%d %H:%M:%f', 'now')`;

/** The id of a session's newest chat_history row; takes the session id as its one parameter. */
const LATEST_ROW = `(SELECT id FROM chat_history WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT 1)`;

/** A session head's columns from a chat_history row (see `SessionHead`), all but `createdAt`. */
const HEAD_COLUMNS = `session_id AS id,
  COALESCE(json_extract(agent_config, '$.externalProvider'),
    CASE WHEN json_extract(agent_config, '$.coordinator') = 1 THEN 'coordinator' ELSE 'chat' END) AS kind,
  COALESCE(title, model_name, 'Chat') AS title,
  COALESCE(project_id, 'general') AS projectId,
  COALESCE(task_id, COALESCE(project_id, 'general') || ':default') AS taskId,
  COALESCE(activity_status, 'idle') AS status, updated_at AS updatedAt,
  json_extract(agent_config, '$.projectDirectory') AS projectDirectory,
  json_extract(agent_config, '$.parentSessionId') AS parentSessionId`;

/** Rows per INSERT: four parameters each, well under SQLite's variable limit. */
const EVENT_INSERT_CHUNK = 200;

/** A session's activity is kept as the buckets of this many milliseconds it had events in. */
export const ACTIVITY_BUCKET_MS = 5 * 60_000;

/** Set once the activity of events stored before `session_activity` existed has been filled in. */
const ACTIVITY_BACKFILL_KEY = 'activity_backfill';

/** Set once `chat_summaries` holds a summary for every chat stored before the table existed. */
const SUMMARY_BACKFILL_KEY = 'summary_backfill';

/** How much of a chat's last assistant message the workspace overview shows. */
const SUMMARY_CHARS = 1200;

/** A chat's last non-empty assistant message, cut to `SUMMARY_CHARS`: what `chat_summaries` holds. */
export function chatSummary(messages: ReadonlyArray<Record<string, unknown> | null | undefined>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'assistant' || message.content == null) continue;
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    if (text) return text.slice(0, SUMMARY_CHARS);
  }
  return '';
}

/** The newest stored row of a session, without its transcript. */
export interface SessionHead {
  id: string;
  kind: string;
  title: string;
  projectId: string;
  taskId: string;
  status: string;
  updatedAt: string;
  createdAt: string;
  projectDirectory?: string;
  parentSessionId?: string;
  goal?: ChatGoal;
  /** A reflection chat: the session it reflects on. */
  reflectionOf?: ReflectionTarget;
}

export interface WorkingDirectory {
  directory: string;
  projectId: string;
  /** The session that used it last. */
  sessionId: string;
  updatedAt: string;
}

export interface ChatHistoryRecord {
  activityStatus?: string;
  externalState?: Record<string, unknown>;
  sessionId: string;
  modelName?: string;
  endpoint?: string;
  systemPrompt?: string;
  title?: string;
  agentConfig?: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  /**
   * The legacy `event_log` column: a whole serialized event log (see
   * instrumentation/event-log.ts) from before events were stored one per row
   * in `session_events`. No writer sets it any more; an INSERT carrying it
   * seeds such a row (tests of the migration do), and `migrateEventLog`
   * moves it into `session_events` the first time the session is read.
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
  /**
   * The session that spawned this one (a chat's run_coding_agent /
   * workspace_launch child). There is no column for it — like
   * projectDirectory it rides inside agent_config, written on the first
   * (INSERT) write and read back with json_extract.
   */
  parentSessionId?: string;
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
  /** The session that spawned this one, when it was launched by another. */
  parentSessionId?: string;
  /** A reflection chat: the session it reflects on, titled as it was when the reflection opened. */
  reflectionOf?: ReflectionTarget;
}

/** The session a reflection chat reflects on (agent_config.reflectionOf). */
export interface ReflectionTarget {
  id: string;
  title: string;
}

/**
 * Persistent chat history store backed by sqlite (~/.synagent/chat_history.db),
 * on one long-lived connection. Columns added since the table was first
 * created are added in place by `initialize`, so an older database opens
 * without a migration step.
 */
export class ChatHistoryStore {
  private db: Database | undefined;
  private writes: Promise<void> = Promise.resolve();
  private readonly dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? path.join(FileService.getSynagentDir(), 'chat_history.db');
  }

  async initialize(): Promise<void> {
    if (this.db) return;
    this.db = await open({ filename: this.dbPath, driver: sqlite3.Database });
    // Another process reading the store (a probe, a copy) must not fail our
    // writes: under WAL readers and the writer go on together, and the
    // timeout waits out what still conflicts (another writer). The driver's
    // default of 1 s, under a rollback journal, failed every save a long read overlapped.
    await this.db.exec('PRAGMA busy_timeout = 10000');
    try {
      await this.db.get('PRAGMA journal_mode = WAL');
    } catch (err) {
      console.warn('[ChatHistoryStore] Could not switch to WAL; staying on the rollback journal:', err);
    }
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
    for (const column of ['activity_status', 'external_state', 'goal']) {
      if (!cols.some((c) => c.name === column)) await this.db.exec(`ALTER TABLE chat_history ADD COLUMN ${column} TEXT`);
    }
    await this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_chat_scope ON chat_history (project_id, task_id)`,
    );
    // A session's events, one row each, appended as they happen, so a save
    // never rewrites (or keeps in memory) a whole log.
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        event TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_session_events_type ON session_events (session_id, type);
    `);
    // When each session was doing something (the dashboard's timeline), the
    // dashboard's paused tasks, and a few values the server keeps for itself.
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_activity (
        session_id TEXT NOT NULL,
        bucket INTEGER NOT NULL,
        PRIMARY KEY (session_id, bucket)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_session_activity_bucket ON session_activity (bucket);
      CREATE TABLE IF NOT EXISTS task_pauses (
        session_id TEXT PRIMARY KEY,
        paused_at TEXT NOT NULL,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_completions (
        session_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        running INTEGER NOT NULL,
        finished_at TEXT,
        error INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_summaries (
        session_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL
      );
    `);
    await this.backfillSummaries();
  }

  /**
   * Give every chat stored before `chat_summaries` existed its summary, once.
   * Read from the transcripts, as the overview used to on every request
   * (parsing 500 MB of JSON took seconds); a failure is retried next start.
   */
  private async backfillSummaries(): Promise<void> {
    if (await this.getState(SUMMARY_BACKFILL_KEY)) return;
    const db = this.assertReady();
    try {
      await db.run(
        `WITH latest AS (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY updated_at DESC, id DESC) AS rank
           FROM chat_history
         ) INSERT OR IGNORE INTO chat_summaries (session_id, summary)
         SELECT c.session_id, COALESCE((SELECT substr(json_extract(value, '$.content'), 1, ${SUMMARY_CHARS})
             FROM json_each(c.message_history)
             WHERE json_extract(value, '$.role') = 'assistant' AND json_extract(value, '$.content') != ''
             ORDER BY CAST(key AS INTEGER) DESC LIMIT 1), '')
         FROM latest l JOIN chat_history c ON c.id = l.id
         WHERE l.rank = 1 AND json_valid(c.message_history)`,
      );
      await this.setState(SUMMARY_BACKFILL_KEY, new Date().toISOString());
    } catch (err) {
      console.warn('[ChatHistoryStore] Could not fill in chat summaries:', err);
    }
  }

  /** Sessions whose legacy `event_log` column has been moved into `session_events` this process. */
  private migratedEventLogs = new Set<string>();

  /**
   * Move a row's legacy `event_log` JSON into `session_events`, once: the
   * rows are inserted (idempotently), then the column is cleared. A crash in
   * between only repeats the insert next time.
   */
  private async migrateEventLog(sessionId: string): Promise<void> {
    if (this.migratedEventLogs.has(sessionId)) return;
    const db = this.assertReady();
    const row = await db.get<{ event_log: string | null }>(
      `SELECT event_log FROM chat_history WHERE session_id = ? AND event_log IS NOT NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [sessionId],
    );
    if (row?.event_log) {
      await this.insertEvents(sessionId, decodeEventLog(row.event_log));
      await db.run(`UPDATE chat_history SET event_log = NULL WHERE session_id = ?`, [sessionId]);
    }
    this.migratedEventLogs.add(sessionId);
  }

  /** Insert or replace events, a chunk per statement (each atomic; no transaction on the shared connection). */
  private async insertEvents(sessionId: string, entries: BufferedEvent[]): Promise<void> {
    const db = this.assertReady();
    for (let i = 0; i < entries.length; i += EVENT_INSERT_CHUNK) {
      const chunk = entries.slice(i, i + EVENT_INSERT_CHUNK);
      const params: unknown[] = [];
      for (const { seq, event } of chunk) params.push(sessionId, seq, event.type, JSON.stringify(event));
      await db.run(
        `INSERT OR REPLACE INTO session_events (session_id, seq, type, event) VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}`,
        params,
      );
    }
    if (entries.some(({ event }) => ['message_user', 'session_status', 'done', 'turn_ended'].includes(event.type))) {
      const previous = await db.get<CompletionState>('SELECT seq, running, finished_at AS finishedAt, error FROM session_completions WHERE session_id = ?', sessionId);
      let state: CompletionState = previous ?? { seq: 0, running: false, error: false };
      for (const { seq, event } of entries) state = completionEvent(state, seq, event);
      if (state !== previous) await db.run(
        'INSERT INTO session_completions VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET seq=excluded.seq, running=excluded.running, finished_at=excluded.finished_at, error=excluded.error WHERE excluded.seq > session_completions.seq',
        [sessionId, state.seq, Number(state.running), state.finishedAt ?? null, Number(state.error)],
      );
    }
    const buckets = new Set<number>();
    for (const { event } of entries) {
      const at = Date.parse(event.timestamp ?? '');
      if (Number.isFinite(at)) buckets.add(Math.floor(at / ACTIVITY_BUCKET_MS));
    }
    if (buckets.size > 0) {
      const rows = [...buckets];
      await db.run(
        `INSERT OR IGNORE INTO session_activity (session_id, bucket) VALUES ${rows.map(() => '(?, ?)').join(', ')}`,
        rows.flatMap((bucket) => [sessionId, bucket]),
      );
    }
  }

  /**
   * Fill in the activity of events stored before `session_activity` existed,
   * once: from `session_events`, and from the legacy `event_log` column of
   * sessions updated since `sinceMs` (default: the last 30 days). A session
   * at a time, so other queries are not held up for long.
   */
  async backfillActivity(sinceMs = Date.now() - 30 * 86_400_000): Promise<number> {
    const db = this.assertReady();
    if (await this.getState(ACTIVITY_BACKFILL_KEY)) return 0;
    const bucketSeconds = ACTIVITY_BUCKET_MS / 1000;
    const bucketOf = (json: string) =>
      `CAST(CAST(strftime('%s', json_extract(${json})) AS INTEGER) / ${bucketSeconds} AS INTEGER)`;
    let done = 0;
    const stored = await db.all<Array<{ session_id: string }>>(`SELECT DISTINCT session_id FROM session_events`);
    for (const { session_id: id } of stored) {
      await db.run(
        `INSERT OR IGNORE INTO session_activity (session_id, bucket)
         SELECT DISTINCT session_id, ${bucketOf(`event, '$.timestamp'`)} FROM session_events
         WHERE session_id = ? AND json_extract(event, '$.timestamp') IS NOT NULL`,
        [id],
      );
      done += 1;
    }
    const since = new Date(sinceMs).toISOString().replace('T', ' ').slice(0, 19);
    const legacy = await db.all<Array<{ session_id: string }>>(
      `SELECT DISTINCT session_id FROM chat_history WHERE event_log IS NOT NULL AND updated_at >= ?`,
      [since],
    );
    for (const { session_id: id } of legacy) {
      await db.run(
        `INSERT OR IGNORE INTO session_activity (session_id, bucket)
         SELECT DISTINCT c.session_id, ${bucketOf(`j.value, '$.event.timestamp'`)}
         FROM chat_history c, json_each(c.event_log) j
         WHERE c.session_id = ? AND c.event_log IS NOT NULL AND json_extract(j.value, '$.event.timestamp') IS NOT NULL`,
        [id],
      );
      done += 1;
    }
    await this.setState(ACTIVITY_BACKFILL_KEY, new Date().toISOString());
    return done;
  }

  /** Each session's activity buckets from `sinceBucket` on. */
  async readActivity(sinceBucket: number): Promise<Array<{ sessionId: string; bucket: number }>> {
    return this.assertReady().all<Array<{ sessionId: string; bucket: number }>>(
      `SELECT session_id AS sessionId, bucket FROM session_activity WHERE bucket >= ? ORDER BY session_id, bucket`,
      [sinceBucket],
    );
  }

  /** The newest stored row of each of these sessions, without its transcript. */
  async listSessionHeads(ids: string[]): Promise<SessionHead[]> {
    const db = this.assertReady();
    const heads = new Map<string, SessionHead>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += EVENT_INSERT_CHUNK) {
      const chunk = unique.slice(i, i + EVENT_INSERT_CHUNK);
      const rows = await db.all<Array<Omit<SessionHead, 'goal' | 'reflectionOf'> & { projectDirectory: string | null; parentSessionId: string | null; goal: string | null; reflectionOf: string | null }>>(
        `SELECT ${HEAD_COLUMNS}, created_at AS createdAt, goal,
           json_extract(agent_config, '$.reflectionOf') AS reflectionOf
         FROM chat_history WHERE session_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY id ASC`,
        chunk,
      );
      for (const row of rows) {
        const { reflectionOf: rawReflection, ...rest } = row;
        const reflectionOf = parseReflectionTarget(rawReflection);
        heads.set(row.id, {
          ...rest,
          updatedAt: storedTimeIso(row.updatedAt),
          createdAt: storedTimeIso(row.createdAt),
          projectDirectory: row.projectDirectory ?? undefined,
          parentSessionId: row.parentSessionId ?? undefined,
          goal: parseGoal(row.goal),
          ...(reflectionOf ? { reflectionOf } : {}),
        });
      }
    }
    return [...heads.values()];
  }

  /**
   * Where the `turns`-th last user turn before `beforeSeq` starts: the seq of
   * that `message_user` event, or undefined when there are no more turns than
   * that (everything before is the window).
   */
  async turnStartSeq(sessionId: string, turns: number, beforeSeq = Number.MAX_SAFE_INTEGER): Promise<number | undefined> {
    await this.migrateEventLog(sessionId);
    const rows = await this.assertReady().all<Array<{ seq: number }>>(
      `SELECT seq FROM session_events WHERE session_id = ? AND type = 'message_user' AND seq < ?
       ORDER BY seq DESC LIMIT 1 OFFSET ?`,
      [sessionId, beforeSeq, Math.max(0, turns - 1)],
    );
    return rows[0]?.seq;
  }

  /**
   * How many turns a session has run, from its stored events: messages that
   * started a turn (one steered into a running turn did not), or a workflow
   * run's calls to the model.
   */
  async countTurns(sessionId: string, unit: SessionInfo['turnUnit']): Promise<number> {
    await this.migrateEventLog(sessionId);
    const row = await this.assertReady().get<{ turns: number }>(
      unit === 'model-call'
        ? `SELECT COUNT(*) AS turns FROM session_events WHERE session_id = ? AND type = 'prompt_execution_started'`
        : `SELECT COUNT(*) AS turns FROM session_events WHERE session_id = ? AND type = 'message_user'
           AND COALESCE(json_extract(event, '$.data.delivery'), '') <> 'steer'`,
      [sessionId],
    );
    return row?.turns ?? 0;
  }

  /** The first user turn starting at or after `fromSeq` and before `beforeSeq`. */
  async firstTurnFrom(sessionId: string, fromSeq: number, beforeSeq = Number.MAX_SAFE_INTEGER): Promise<number | undefined> {
    const rows = await this.assertReady().all<Array<{ seq: number }>>(
      `SELECT seq FROM session_events WHERE session_id = ? AND type = 'message_user' AND seq >= ? AND seq < ?
       ORDER BY seq ASC LIMIT 1`,
      [sessionId, fromSeq, beforeSeq],
    );
    return rows[0]?.seq;
  }

  /** Whether the session has stored events before `seq`. */
  async hasEventsBefore(sessionId: string, seq: number): Promise<boolean> {
    const rows = await this.assertReady().all<Array<{ seq: number }>>(
      'SELECT seq FROM session_events WHERE session_id = ? AND seq < ? LIMIT 1', [sessionId, seq],
    );
    return rows.length > 0;
  }

  /** The reflection chats opened on a session (agent_config.reflectionOf), newest first. */
  async listReflections(targetId: string): Promise<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>> {
    const rows = await this.assertReady().all<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>>(
      `SELECT session_id AS id, COALESCE(title, 'Reflection') AS title, COALESCE(activity_status, 'idle') AS status,
         MAX(updated_at) AS updatedAt, MIN(created_at) AS createdAt
       FROM chat_history WHERE json_extract(agent_config, '$.reflectionOf.id') = ?
       GROUP BY session_id ORDER BY updatedAt DESC LIMIT 50`,
      [targetId],
    );
    return rows.map((row) => ({ ...row, updatedAt: storedTimeIso(row.updatedAt), createdAt: storedTimeIso(row.createdAt) }));
  }

  /** The followup chats opened from a session (agent_config.followupOf), newest first. */
  async listFollowups(targetId: string): Promise<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>> {
    const rows = await this.assertReady().all<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>>(
      `SELECT session_id AS id, COALESCE(title, 'Followup') AS title, COALESCE(activity_status, 'idle') AS status,
         MAX(updated_at) AS updatedAt, MIN(created_at) AS createdAt
       FROM chat_history WHERE json_extract(agent_config, '$.followupOf.id') = ?
       GROUP BY session_id ORDER BY updatedAt DESC LIMIT 50`,
      [targetId],
    );
    return rows.map((row) => ({ ...row, updatedAt: storedTimeIso(row.updatedAt), createdAt: storedTimeIso(row.createdAt) }));
  }

  /**
   * Every working directory chats ran in, per project, with the session that
   * used it last: the one a deliverable link of that directory is signed
   * under. Newest first.
   */
  async listWorkingDirectories(): Promise<WorkingDirectory[]> {
    // SQLite takes the bare session_id from the row holding MAX(updated_at).
    const rows = await this.assertReady().all<WorkingDirectory[]>(
      `SELECT json_extract(agent_config, '$.projectDirectory') AS directory,
         COALESCE(project_id, 'general') AS projectId,
         session_id AS sessionId, MAX(updated_at) AS updatedAt
       FROM chat_history
       WHERE json_extract(agent_config, '$.projectDirectory') IS NOT NULL
       GROUP BY directory, projectId
       ORDER BY updatedAt DESC`,
    );
    return rows.map((row) => ({ ...row, updatedAt: storedTimeIso(row.updatedAt) }));
  }

  /** Record (or replace) a paused task. The record is the caller's, stored as JSON. */
  async savePause(sessionId: string, pausedAt: string, record: unknown): Promise<void> {
    await this.assertReady().run(
      `INSERT OR REPLACE INTO task_pauses (session_id, paused_at, record) VALUES (?, ?, ?)`,
      [sessionId, pausedAt, JSON.stringify(record)],
    );
  }

  /** Every paused task, most recently paused first. */
  async listPauses<T = unknown>(): Promise<Array<{ sessionId: string; pausedAt: string; record: T }>> {
    const rows = await this.assertReady().all<Array<{ session_id: string; paused_at: string; record: string }>>(
      `SELECT session_id, paused_at, record FROM task_pauses ORDER BY paused_at DESC`,
    );
    const out: Array<{ sessionId: string; pausedAt: string; record: T }> = [];
    for (const row of rows) {
      try {
        out.push({ sessionId: row.session_id, pausedAt: row.paused_at, record: JSON.parse(row.record) as T });
      } catch {
        /* a record that does not parse is skipped */
      }
    }
    return out;
  }

  /** Forget a paused task. True when there was one. */
  async deletePause(sessionId: string): Promise<boolean> {
    const res = await this.assertReady().run(`DELETE FROM task_pauses WHERE session_id = ?`, [sessionId]);
    return ((res as { changes?: number } | undefined)?.changes ?? 0) > 0;
  }

  async getState(key: string): Promise<string | undefined> {
    const row = await this.assertReady().get<{ value: string }>(`SELECT value FROM app_state WHERE key = ?`, [key]);
    return row?.value;
  }

  async setState(key: string, value: string): Promise<void> {
    await this.assertReady().run(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`, [key, value]);
  }

  async takeState(key: string): Promise<string | undefined> {
    const row = await this.assertReady().get<{ value: string }>('DELETE FROM app_state WHERE key = ? RETURNING value', [key]);
    return row?.value;
  }

  async isSelfImprovement(sessionId: string): Promise<boolean> {
    const row = await this.assertReady().get<{ kind: string | null }>(
      "SELECT json_type(agent_config, '$.selfImprovement') AS kind FROM chat_history WHERE session_id = ? ORDER BY id DESC LIMIT 1",
      sessionId,
    );
    return row?.kind === 'object';
  }

  async listCompletions(since: string): Promise<SessionCompletion[]> {
    const rows = await this.assertReady().all<Array<Omit<SessionCompletion, 'error'> & { error: number }>>(
      "SELECT f.session_id AS id, COALESCE(c.title, c.model_name, 'Chat') AS title, " +
      "COALESCE(json_extract(c.agent_config, '$.externalProvider'), 'chat') AS kind, " +
      "json_extract(c.agent_config, '$.parentSessionId') AS parentSessionId, f.finished_at AS finishedAt, f.error " +
      "FROM session_completions f JOIN chat_history c ON c.id = (SELECT MAX(id) FROM chat_history WHERE session_id=f.session_id) " +
      "WHERE f.finished_at >= ? AND COALESCE(json_extract(c.agent_config, '$.coordinator'), 0) != 1",
      since,
    );
    return rows.map((row) => ({ ...row, error: Boolean(row.error) }));
  }

  private static parseEvents(rows: Array<{ seq: number; event: string }>): BufferedEvent[] {
    const out: BufferedEvent[] = [];
    for (const { seq, event } of rows) {
      try {
        out.push({ seq, event: JSON.parse(event) as SessionWireEvent });
      } catch {
        /* a row that does not parse is skipped, not fatal */
      }
    }
    return out;
  }

  /** Append a session's new events (an event already stored under its seq is replaced). */
  async appendEvents(sessionId: string, entries: BufferedEvent[]): Promise<void> {
    if (entries.length === 0) return;
    await this.migrateEventLog(sessionId);
    await this.insertEvents(sessionId, entries);
  }

  /** A session's stored events with `afterSeq < seq < beforeSeq`, oldest first, at most `limit`. */
  async readEvents(
    sessionId: string,
    options: { afterSeq?: number; beforeSeq?: number; limit?: number; outline?: OutlineFilter } = {},
  ): Promise<BufferedEvent[]> {
    await this.migrateEventLog(sessionId);
    // An outline skips the steps of collapsed runs by their type, so their
    // text (overflow pages, mostly) is never read; only steps from where the
    // first kept run starts are looked into for their run id.
    const outline = options.outline;
    const skip = outline?.skipTypes.length
      ? outline.keepRuns.length
        ? ` AND (type NOT IN (${outline.skipTypes.map(() => '?').join(', ')}) OR (seq >= ? AND json_extract(event, '$.data.runId') IN (${outline.keepRuns.map(() => '?').join(', ')})))`
        : ` AND type NOT IN (${outline.skipTypes.map(() => '?').join(', ')})`
      : '';
    const skipParams = outline?.skipTypes.length
      ? [...outline.skipTypes, ...(outline.keepRuns.length ? [outline.keepFromSeq, ...outline.keepRuns] : [])]
      : [];
    const rows = await this.assertReady().all<Array<{ seq: number; event: string }>>(
      `SELECT seq, event FROM session_events WHERE session_id = ? AND seq > ? AND seq < ?${skip}
       ORDER BY seq ASC LIMIT ?`,
      [sessionId, options.afterSeq ?? 0, options.beforeSeq ?? Number.MAX_SAFE_INTEGER, ...skipParams, options.limit ?? -1],
    );
    return ChatHistoryStore.parseEvents(rows);
  }

  /** One run's events between two seqs (its start and end), oldest first; the newest `limit`, and how many came before. */
  async readRunEvents(
    sessionId: string,
    runId: string,
    range: { fromSeq: number; toSeq: number; limit: number },
  ): Promise<{ events: BufferedEvent[]; omitted: number }> {
    await this.migrateEventLog(sessionId);
    const where = `session_id = ? AND seq >= ? AND seq <= ? AND type LIKE 'subagent\\_%' ESCAPE '\\' AND json_extract(event, '$.data.runId') = ?`;
    const params = [sessionId, range.fromSeq, range.toSeq, runId];
    const db = this.assertReady();
    const rows = await db.all<Array<{ seq: number; event: string }>>(
      `SELECT seq, event FROM session_events WHERE ${where} ORDER BY seq DESC LIMIT ?`,
      [...params, range.limit],
    );
    let omitted = 0;
    if (rows.length === range.limit) {
      const total = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM session_events WHERE ${where}`, params);
      omitted = Math.max(0, (total?.n ?? 0) - rows.length);
    }
    return { events: ChatHistoryStore.parseEvents(rows.reverse()), omitted };
  }

  /** One stored event, whole. */
  async readEvent(sessionId: string, seq: number): Promise<BufferedEvent | null> {
    await this.migrateEventLog(sessionId);
    const rows = await this.assertReady().all<Array<{ seq: number; event: string }>>(
      'SELECT seq, event FROM session_events WHERE session_id = ? AND seq = ?',
      [sessionId, seq],
    );
    return ChatHistoryStore.parseEvents(rows)[0] ?? null;
  }

  /** A session's newest `limit` stored events, oldest first. */
  async readEventTail(sessionId: string, limit: number): Promise<BufferedEvent[]> {
    await this.migrateEventLog(sessionId);
    const rows = await this.assertReady().all<Array<{ seq: number; event: string }>>(
      `SELECT seq, event FROM session_events WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
      [sessionId, limit],
    );
    return ChatHistoryStore.parseEvents(rows.reverse());
  }

  /** A session's stored events of the given types, oldest first. */
  async readEventsOfTypes(sessionId: string, types: string[]): Promise<BufferedEvent[]> {
    if (types.length === 0) return [];
    await this.migrateEventLog(sessionId);
    const rows = await this.assertReady().all<Array<{ seq: number; event: string }>>(
      `SELECT seq, event FROM session_events WHERE session_id = ? AND type IN (${types.map(() => '?').join(', ')})
       ORDER BY seq ASC`,
      [sessionId, ...types],
    );
    return ChatHistoryStore.parseEvents(rows);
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
   * turns). Writes go one at a time, and each is a single statement: a
   * transaction on this shared connection would take in whatever other
   * writer (event appends, a goal, a title) ran meanwhile, and roll it back
   * with its own failure.
   */
  write(record: ChatHistoryRecord): Promise<void> {
    const next = this.writes.then(() => this.writeRecord(record));
    this.writes = next.catch(() => {});
    return next;
  }

  private async writeRecord(record: ChatHistoryRecord): Promise<void> {
    const db = this.assertReady();
    const shown = (record.messages ?? []).filter((m: any) => m?.role !== 'step');
    const messages = JSON.stringify(shown);
    const summary = chatSummary(shown);
    // `undefined` means "this writer has no opinion" — leave the stored value
    // alone. `null` means "explicitly clear it".
    const executorHistory =
      record.executorMessages === undefined
        ? undefined
        : record.executorMessages === null
          ? null
          : JSON.stringify(record.executorMessages);
    const activityStatus = record.activityStatus ?? null;
    const externalState = record.externalState ? JSON.stringify(record.externalState) : null;

    // The spawning session has no column of its own; like projectDirectory it
    // lives inside agent_config, folded in on the INSERT write so a later
    // follow-up turn (which carries no agentConfig) cannot overwrite it.
    const agentConfig = record.agentConfig
      ? (record.parentSessionId && record.agentConfig.parentSessionId === undefined
          ? { ...record.agentConfig, parentSessionId: record.parentSessionId }
          : record.agentConfig)
      : record.agentConfig;

    if (agentConfig) {
      await db.run(
        `INSERT INTO chat_history (
          session_id, model_name, endpoint, system_prompt, title, agent_config, message_history,
          event_log, executor_history, project_id, task_id, activity_status, external_state, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ${NOW},
          ${NOW}
        )`,
        [
          record.sessionId,
          record.modelName ?? null,
          record.endpoint ?? null,
          record.systemPrompt ?? null,
          record.title ?? null,
          JSON.stringify(agentConfig),
          messages,
          record.eventLog ?? null,
          executorHistory ?? null,
          record.projectId ?? null,
          record.taskId ?? null,
          activityStatus,
          externalState,
        ],
      );
      await this.saveSummary(record.sessionId, summary);
      return;
    }
    const res = await db.run(
      `UPDATE chat_history
         SET message_history = ?,
             executor_history = COALESCE(?, executor_history),
             activity_status = COALESCE(?, activity_status),
             external_state = COALESCE(?, external_state),
             updated_at = ${NOW}
       WHERE id = ${LATEST_ROW}`,
      [messages, executorHistory ?? null, activityStatus, externalState, record.sessionId],
    );
    if (((res as { changes?: number } | undefined)?.changes ?? 0) > 0) await this.saveSummary(record.sessionId, summary);
  }

  private async saveSummary(sessionId: string, summary: string): Promise<void> {
    await this.assertReady().run(
      `INSERT INTO chat_summaries (session_id, summary) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET summary = excluded.summary`,
      [sessionId, summary],
    );
  }

  /** Set or clear (null) a chat's goal, on its newest row. */
  async setGoal(sessionId: string, goal: ChatGoal | null): Promise<void> {
    await this.assertReady().run(
      `UPDATE chat_history SET goal = ? WHERE id = ${LATEST_ROW}`,
      [goal ? JSON.stringify(goal) : null, sessionId],
    );
  }

  /** The chats whose goal is on. */
  async listGoalSessions(): Promise<Array<{ sessionId: string; goal: ChatGoal }>> {
    const rows = await this.assertReady().all<Array<{ session_id: string; goal: string }>>(
      `SELECT session_id, goal FROM chat_history WHERE goal IS NOT NULL AND json_extract(goal, '$.state') = 'on'`,
    );
    return rows.flatMap((row) => {
      const goal = parseGoal(row.goal);
      return goal ? [{ sessionId: row.session_id, goal }] : [];
    });
  }

  /** Set the title on a session's newest row; the message history is untouched. */
  async setTitle(sessionId: string, title: string): Promise<void> {
    await this.assertReady().run(
      `UPDATE chat_history SET title = ?, updated_at = ${NOW} WHERE id = ${LATEST_ROW}`,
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
         SET project_id = ?, task_id = ?, updated_at = ${NOW}
       WHERE session_id = ?`,
      [scope.projectId, scope.taskId, sessionId],
    );
  }

  /**
   * The chat's working directory lives inside agent_config.projectDirectory
   * (there is no column for it). `json_set` patches just that key so a resume
   * picks up the new directory; COALESCE guards a row with no config yet.
   * The directory is also added to agent_config.grantedDirectories (seeded
   * with the one it replaces) unless it is listed already, so the chat may
   * move back to either with fs_cwd.
   */
  async setWorkingDirectory(sessionId: string, directory: string): Promise<void> {
    const db = this.assertReady();
    const granted = `COALESCE(json_extract(agent_config, '$.grantedDirectories'), json_array(json_extract(agent_config, '$.projectDirectory')))`;
    await db.run(
      `UPDATE chat_history
         SET agent_config = json_set(COALESCE(agent_config, '{}'), '$.grantedDirectories', json_insert(${granted}, '$[#]', ?))
       WHERE session_id = ?
         AND NOT EXISTS (SELECT 1 FROM json_each(${granted}) WHERE value = ?)`,
      [directory, sessionId, directory],
    );
    await db.run(
      `UPDATE chat_history
         SET agent_config = json_set(COALESCE(agent_config, '{}'), '$.projectDirectory', ?),
             updated_at = ${NOW}
       WHERE session_id = ?`,
      [directory, sessionId],
    );
  }

  /** The folders a chat may move to with fs_cwd without asking (agent_config.grantedDirectories). */
  async setGrantedDirectories(sessionId: string, directories: string[]): Promise<void> {
    const db = this.assertReady();
    await db.run(
      `UPDATE chat_history
         SET agent_config = json_set(COALESCE(agent_config, '{}'), '$.grantedDirectories', json(?)),
             updated_at = ${NOW}
       WHERE session_id = ?`,
      [JSON.stringify(directories), sessionId],
    );
  }

  /**
   * The MCP servers a chat has, after it attached one (mcp_attach): a resume
   * connects what agent_config.mcpServers names.
   */
  async setMcpServers(sessionId: string, servers: string[]): Promise<void> {
    const db = this.assertReady();
    await db.run(
      `UPDATE chat_history
         SET agent_config = json_set(COALESCE(agent_config, '{}'), '$.mcpServers', json(?)),
             updated_at = ${NOW}
       WHERE session_id = ?`,
      [JSON.stringify(servers), sessionId],
    );
  }

  /** `null` removes the key (json_patch is a merge patch): no model or effort chosen, the default applies. */
  async setExecutionSettings(sessionId: string, settings: { model?: string | null; effort?: string | null }): Promise<void> {
    const db = this.assertReady();
    await db.run(`UPDATE chat_history SET agent_config = json_patch(COALESCE(agent_config, '{}'), ?),
      model_name = COALESCE(?, model_name) WHERE session_id = ?`,
      [JSON.stringify(settings), settings.model ?? null, sessionId]);
  }

  /**
   * Point a chat at another connection (and, optionally, a model on it). A
   * resume builds the executor from agent_config, so this is what moves the
   * chat; model_name / endpoint follow for the history views. Returns the
   * number of rows changed.
   */
  async setConnection(
    sessionId: string,
    to: { connectionId: string; provider: string; model: string | null; modelName: string | null; endpoint: string | null },
  ): Promise<number> {
    const db = this.assertReady();
    // No model chosen: the key goes, rather than holding null, which a resume
    // read as a model named and refused.
    const config = to.model
      ? `json_set(COALESCE(agent_config, '{}'), '$.connectionId', ?, '$.provider', ?, '$.model', ?)`
      : `json_remove(json_set(COALESCE(agent_config, '{}'), '$.connectionId', ?, '$.provider', ?), '$.model')`;
    const result = await db.run(
      `UPDATE chat_history
         SET agent_config = ${config},
             model_name = ?, endpoint = ?,
             updated_at = ${NOW}
       WHERE session_id = ?`,
      [to.connectionId, to.provider, ...(to.model ? [to.model] : []), to.modelName, to.endpoint, sessionId],
    );
    return result.changes ?? 0;
  }

  /**
   * Make a finished self-improvement run an ordinary chat: its config becomes
   * a chat's and its executor history what the chat starts from. The
   * transcript and its events stay as they are. Returns how many rows changed.
   */
  async convertToChat(
    sessionId: string,
    to: { agentConfig: Record<string, unknown>; executorMessages: unknown[]; modelName: string | null; endpoint: string | null },
  ): Promise<number> {
    const result = await this.assertReady().run(
      `UPDATE chat_history
         SET agent_config = ?, executor_history = ?, model_name = ?, endpoint = ?,
             updated_at = ${NOW}
       WHERE session_id = ?`,
      [JSON.stringify(to.agentConfig), JSON.stringify(to.executorMessages), to.modelName, to.endpoint, sessionId],
    );
    return result.changes ?? 0;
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
         SET project_id = ?, task_id = ?, updated_at = ${NOW}
       WHERE ${clauses.join(' OR ')}`,
      params,
    );
    return (res as { changes?: number } | undefined)?.changes ?? 0;
  }

  /** Remove every persisted row for a chat session. Returns rows deleted. */
  async deleteChat(sessionId: string): Promise<number> {
    const db = this.assertReady();
    const res = await db.run(`DELETE FROM chat_history WHERE session_id = ?`, [sessionId]);
    for (const table of ['session_events', 'session_activity', 'task_pauses', 'session_completions', 'chat_summaries']) {
      await db.run(`DELETE FROM ${table} WHERE session_id = ?`, [sessionId]);
    }
    return (res as { changes?: number } | undefined)?.changes ?? 0;
  }

  async getHistory(
    sessionId: string,
  ): Promise<{
    messages: Array<Record<string, unknown>>;
    agentConfig: Record<string, unknown> | null;
    systemPrompt?: string;
    title?: string;
    eventLog?: string;
    /**
     * The executor's own history as last persisted, post-compaction.
     * `undefined` for rows written before the column existed — the caller
     * then falls back to rebuilding the wire shape from `messages`.
     */
    executorMessages?: Array<Record<string, unknown>>;
    activityStatus?: string;
    externalState?: Record<string, unknown>;
    goal?: ChatGoal;
    createdAt?: string;
    updatedAt?: string;
    projectId?: string;
    taskId?: string;
  }> {
    const db = this.assertReady();
    const row = await db.get<{
      message_history: string;
      system_prompt: string | null;
      agent_config: string | null;
      title: string | null;
      event_log: string | null;
      executor_history: string | null;
      activity_status: string | null;
      external_state: string | null;
      goal: string | null;
      created_at: string;
      updated_at: string;
      project_id: string | null;
      task_id: string | null;
    }>(
      `SELECT message_history, system_prompt, agent_config, title, event_log, executor_history,
              project_id, task_id, activity_status, external_state, goal, created_at, updated_at FROM chat_history
         WHERE id = ${LATEST_ROW}`,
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
    let externalState: Record<string, unknown> | undefined;
    if (row.external_state) {
      try {
        externalState = JSON.parse(row.external_state);
      } catch (err) {
        // A coding session resumes without its CLI thread rather than not at all.
        console.error('[ChatHistoryStore] Failed to parse external_state:', err);
      }
    }
    return {
      messages,
      agentConfig,
      systemPrompt: row.system_prompt ?? undefined,
      title: row.title ?? undefined,
      eventLog: row.event_log ?? undefined,
      executorMessages,
      activityStatus: row.activity_status ?? undefined,
      externalState,
      goal: parseGoal(row.goal),
      createdAt: storedTimeIso(row.created_at),
      updatedAt: storedTimeIso(row.updated_at),
      projectId: row.project_id ?? undefined,
      taskId: row.task_id ?? undefined,
    };
  }

  async listRecent(limit: number = 10): Promise<RecentChatSummary[]> {
    const db = this.assertReady();
    // The sessions tree lists every chat grouped by project and task, so this
    // cap is the hard ceiling on visible history — a chat past it is simply
    // absent, with nothing to say why.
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
      parent_session_id: string | null;
      reflection_of: string | null;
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
              updated_at, agent_config, project_id, task_id,
              json_extract(agent_config, '$.parentSessionId') AS parent_session_id,
              json_extract(agent_config, '$.reflectionOf') AS reflection_of
         FROM ranked
         WHERE session_rank = 1
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      capped,
    );
    return rows.map((r) => {
      const reflectionOf = parseReflectionTarget(r.reflection_of);
      return {
        sessionId: r.session_id,
        modelName: r.model_name ?? undefined,
        systemPrompt: r.system_prompt ?? undefined,
        title: r.title ?? undefined,
        createdAt: storedTimeIso(r.created_at),
        updatedAt: storedTimeIso(r.updated_at),
        projectDirectory: projectDirectoryOf(r.agent_config),
        projectId: r.project_id ?? undefined,
        taskId: r.task_id ?? undefined,
        parentSessionId: r.parent_session_id ?? undefined,
        ...(reflectionOf ? { reflectionOf } : {}),
      };
    });
  }

  /**
   * The newest `limit` chats as workspace activity, optionally only those
   * stored under `projectId`. Rows are ranked on narrow columns and joined
   * back: a window over `SELECT *` copied every transcript into its sorter
   * (650 MB here, six seconds a request).
   */
  async listActivity(limit = 2000, projectId?: string, topLevel = false): Promise<WorkspaceActivity[]> {
    const rows = await this.assertReady().all<Array<WorkspaceActivity & { untitled: number }>>(
      `WITH ranked AS (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY updated_at DESC, id DESC) AS rank,
           MIN(created_at) OVER (PARTITION BY session_id) AS first_created
         FROM chat_history ${!projectId ? '' : projectId === 'general' ? `WHERE project_id IS NULL OR project_id = ?` : `WHERE project_id = ?`}
       ) SELECT ${HEAD_COLUMNS}, r.first_created AS createdAt, c.title IS NULL AS untitled,
           COALESCE((SELECT summary FROM chat_summaries s WHERE s.session_id = c.session_id), '') AS summary
         FROM ranked r JOIN chat_history c ON c.id = r.id
         WHERE r.rank = 1${topLevel ? ` AND json_extract(c.agent_config, '$.parentSessionId') IS NULL` : ''}
         ORDER BY c.updated_at DESC, c.id DESC LIMIT ?`,
      ...(projectId ? [projectId] : []), Math.min(Math.max(1, limit), 2000),
    );
    // The research map reads titles as subjects, and a model's name is none.
    return rows.map(({ untitled, ...row }) => ({
      ...row, ...(topLevel && untitled ? { title: 'Untitled chat' } : {}),
      updatedAt: storedTimeIso(row.updatedAt), createdAt: storedTimeIso(row.createdAt),
    }));
  }

  async close(): Promise<void> {
    await this.writes;
    if (this.db) {
      await this.db.close();
      this.db = undefined;
    }
  }
}

function parseGoal(raw: string | null | undefined): ChatGoal | undefined {
  if (!raw) return undefined;
  try {
    const goal = JSON.parse(raw) as ChatGoal;
    return goal && typeof goal.text === 'string' && typeof goal.state === 'string' ? goal : undefined;
  } catch {
    return undefined;
  }
}

/** A reflection chat's target, from `json_extract(agent_config, '$.reflectionOf')`. */
function parseReflectionTarget(raw: string | null | undefined): ReflectionTarget | undefined {
  if (!raw) return undefined;
  try {
    const target = JSON.parse(raw) as { id?: unknown; title?: unknown };
    return typeof target?.id === 'string' && target.id
      ? { id: target.id, title: typeof target.title === 'string' ? target.title : '' }
      : undefined;
  } catch {
    return undefined;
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
