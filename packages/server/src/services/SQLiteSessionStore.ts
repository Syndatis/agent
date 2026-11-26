import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import session, { type SessionData } from 'express-session';
import sqlite3 from 'sqlite3';

type StoreCallback = (error?: unknown) => void;
type GetCallback = (error: unknown, session?: SessionData | null) => void;

interface SessionRow {
  sess: string;
  expires_at: number;
}

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The callback for a write nobody waits on. Without one, node-sqlite3 emits
 * the failure as an 'error' event on the statement, which nothing listens
 * for, and the process exits.
 */
function logFailure(what: string): (error: Error | null) => void {
  return (error) => {
    if (error) console.warn(`[http-sessions] ${what} failed:`, error.message);
  };
}

/**
 * Small persistent express-session store backed by the server's existing
 * sqlite3 dependency. Opening is lazy so importing the server in a unit test
 * does not create files under the caller's real configuration directory.
 */
export class SQLiteSessionStore extends session.Store {
  private db: sqlite3.Database | undefined;
  private ready: Promise<sqlite3.Database> | undefined;

  constructor(private readonly filename: string) {
    super();
  }

  private getDatabase(): Promise<sqlite3.Database> {
    if (this.ready) return this.ready;
    const prepareDirectory = this.filename === ':memory:'
      ? Promise.resolve()
      : fs.mkdir(path.dirname(this.filename), { recursive: true, mode: 0o700 });
    const opening = prepareDirectory.then(() => new Promise<sqlite3.Database>((resolve, reject) => {
      const db = new sqlite3.Database(this.filename, (openError) => {
        if (openError) {
          reject(openError);
          return;
        }
        this.db = db;
        const fail = (error: unknown): void => {
          this.db = undefined;
          db.close(() => reject(error));
        };
        db.serialize(() => {
          db.run('PRAGMA journal_mode = WAL', logFailure('enabling WAL'));
          db.run(
            `CREATE TABLE IF NOT EXISTS http_sessions (
              sid TEXT PRIMARY KEY,
              sess TEXT NOT NULL,
              expires_at INTEGER NOT NULL
            )`,
            (schemaError) => {
              if (schemaError) {
                fail(schemaError);
                return;
              }
              void this.restrictPermissions()
                .then(() => resolve(db))
                .catch(fail);
            },
          );
        });
      });
    }));
    // A failed open is tried again on the next request rather than kept for good.
    this.ready = opening.catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private async restrictPermissions(): Promise<void> {
    if (this.filename === ':memory:' || process.platform === 'win32') return;
    try {
      await fs.chmod(this.filename, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['ENOENT', 'EROFS', 'EPERM'].includes(code ?? '')) throw error;
    }
  }

  private expiresAt(sess: SessionData): number {
    const expires = sess.cookie?.expires;
    if (expires) {
      const timestamp = new Date(expires).getTime();
      if (Number.isFinite(timestamp)) return timestamp;
    }
    const maxAge = sess.cookie?.maxAge;
    return Date.now() + (typeof maxAge === 'number' ? maxAge : DEFAULT_TTL_MS);
  }

  get(sid: string, callback: GetCallback): void {
    void this.getDatabase().then((db) => {
      db.get(
        'SELECT sess, expires_at FROM http_sessions WHERE sid = ?',
        [sid],
        (error, row: SessionRow | undefined) => {
          if (error) return callback(error);
          if (!row) return callback(null, null);
          if (row.expires_at <= Date.now()) {
            db.run('DELETE FROM http_sessions WHERE sid = ?', [sid], logFailure('removing an expired session'));
            return callback(null, null);
          }
          let parsed: SessionData;
          try {
            parsed = JSON.parse(row.sess) as SessionData;
          } catch (parseError) {
            db.run('DELETE FROM http_sessions WHERE sid = ?', [sid], logFailure('removing an unreadable session'));
            return callback(parseError);
          }
          callback(null, parsed);
        },
      );
    }).catch(callback);
  }

  set(sid: string, sess: SessionData, callback: StoreCallback = () => {}): void {
    void this.getDatabase().then((db) => {
      db.run('DELETE FROM http_sessions WHERE expires_at <= ?', [Date.now()], logFailure('purging expired sessions'));
      db.run(
        `INSERT INTO http_sessions (sid, sess, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires_at = excluded.expires_at`,
        [sid, JSON.stringify(sess), this.expiresAt(sess)],
        callback,
      );
    }).catch(callback);
  }

  destroy(sid: string, callback: StoreCallback = () => {}): void {
    void this.getDatabase().then((db) => {
      db.run('DELETE FROM http_sessions WHERE sid = ?', [sid], callback);
    }).catch(callback);
  }

  touch(sid: string, sess: SessionData, callback: StoreCallback = () => {}): void {
    void this.getDatabase().then((db) => {
      db.run(
        'UPDATE http_sessions SET sess = ?, expires_at = ? WHERE sid = ?',
        [JSON.stringify(sess), this.expiresAt(sess), sid],
        callback,
      );
    }).catch(callback);
  }

  async close(): Promise<void> {
    if (!this.ready) return;
    const db = await this.ready.catch(() => undefined);
    if (!db) return;
    await new Promise<void>((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    });
    this.db = undefined;
    this.ready = undefined;
  }
}
