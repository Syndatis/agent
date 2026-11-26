import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { SessionData } from 'express-session';
import sqlite3 from 'sqlite3';

import { SQLiteSessionStore } from '../../../src/services/SQLiteSessionStore.js';

function setSession(store: SQLiteSessionStore, sid: string, value: SessionData): Promise<void> {
  return new Promise((resolve, reject) => {
    store.set(sid, value, (error) => error ? reject(error) : resolve());
  });
}

function getSession(store: SQLiteSessionStore, sid: string): Promise<SessionData | null> {
  return new Promise((resolve, reject) => {
    store.get(sid, (error, value) => error ? reject(error) : resolve(value ?? null));
  });
}

describe('SQLiteSessionStore', () => {
  let directory: string;
  let store: SQLiteSessionStore;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'syndatis-http-session-'));
    store = new SQLiteSessionStore(path.join(directory, 'sessions.sqlite'));
  });

  afterEach(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('persists sessions across store instances', async () => {
    const value = {
      cookie: { originalMaxAge: 60_000, expires: new Date(Date.now() + 60_000), secure: false },
      apiKey: 'secret-key',
    } as SessionData;
    await setSession(store, 'sid-1', value);
    await store.close();

    store = new SQLiteSessionStore(path.join(directory, 'sessions.sqlite'));
    await expect(getSession(store, 'sid-1')).resolves.toMatchObject({ apiKey: 'secret-key' });
  });

  test('does not return expired sessions', async () => {
    await setSession(store, 'expired', {
      cookie: { originalMaxAge: 0, expires: new Date(Date.now() - 1000), secure: false },
    } as SessionData);
    await expect(getSession(store, 'expired')).resolves.toBeNull();
  });

  test('a write that fails reaches the caller and does not take the process down', async () => {
    const file = path.join(directory, 'sessions.sqlite');
    const live = { cookie: { originalMaxAge: 60_000, expires: new Date(Date.now() + 60_000), secure: false } } as SessionData;
    await setSession(store, 'sid-1', live);
    // Turn the table into a view: every DELETE and INSERT on it now fails.
    await new Promise<void>((resolve, reject) => {
      const other = new sqlite3.Database(file, (err) => {
        if (err) return reject(err);
        other.exec(
          "DROP TABLE http_sessions; CREATE VIEW http_sessions AS SELECT 'old' AS sid, '{}' AS sess, 0 AS expires_at;",
          (execErr) => other.close(() => (execErr ? reject(execErr) : resolve())),
        );
      });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(setSession(store, 'sid-2', live)).rejects.toThrow();
    // An expired row whose removal fails still reads as no session.
    await expect(getSession(store, 'old')).resolves.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('a failed open is tried again on the next request', async () => {
    const blocker = path.join(directory, 'not-a-directory');
    await writeFile(blocker, '');
    const retried = new SQLiteSessionStore(path.join(blocker, 'sessions.sqlite'));
    await expect(getSession(retried, 'sid')).rejects.toThrow();
    await rm(blocker);
    await expect(getSession(retried, 'sid')).resolves.toBeNull();
    await retried.close();
  });
});
