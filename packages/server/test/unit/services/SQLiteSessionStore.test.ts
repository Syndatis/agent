import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { SessionData } from 'express-session';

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
});
