/** What the app's alert reads: how the base is doing, without starting an engine to find out. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkKnowledgeHealth,
  configureKnowledgeBase,
  knowledgeHealth,
  openKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

function use(command: string): InMemoryKnowledgeStore {
  const store = new InMemoryKnowledgeStore();
  configureKnowledgeBase(resolveKnowledgeConfig({ command }, {}));
  setKnowledgeStoreForTests(store);
  return store;
}

afterEach(() => {
  vi.useRealTimers();
  setKnowledgeStoreForTests(null);
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
});

describe('knowledgeHealth', () => {
  it('a base nobody has used yet, or one switched off, is no fault', () => {
    const store = use(process.execPath);
    expect(knowledgeHealth()).toEqual({ state: 'ok' });
    expect(store.calls).toEqual({});
    configureKnowledgeBase(resolveKnowledgeConfig({ enabled: false }, {}));
    expect(knowledgeHealth()).toEqual({ state: 'off' });
  });

  it('reports a search that fails, and a check that finds it works again', async () => {
    const store = use(process.execPath);
    store.similarityBroken = true;
    expect((await checkKnowledgeHealth()).state).toBe('search-down');
    expect(knowledgeHealth()).toMatchObject({ state: 'search-down', since: expect.stringMatching(/^\d{4}-/), error: expect.any(String) });
    store.similarityBroken = false;
    expect(await checkKnowledgeHealth()).toEqual({ state: 'ok' });
  });

  it('an engine that does not start keeps the time it first failed, and is tried again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = use(process.execPath);
    const read = store.listObjectTypes.bind(store);
    store.listObjectTypes = async () => { throw new Error('locked by another process'); };
    const since = new Date().toISOString();
    await openKnowledgeBase();
    expect(knowledgeHealth()).toEqual({ state: 'engine-down', since, error: expect.stringContaining('locked by another process') });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await checkKnowledgeHealth()).toMatchObject({ state: 'engine-down', since });
    store.listObjectTypes = read;
    vi.setSystemTime(Date.now() + 6 * 60_000);
    knowledgeHealth();
    await vi.waitFor(() => expect(knowledgeHealth()).toEqual({ state: 'ok' }));
  });

  it.each(['no-such-knowledge-engine', '/no/such/engine'])('an engine that is not on the machine (%s) is told apart', async (command) => {
    const store = use(command);
    store.listObjectTypes = async () => { throw new Error('ENOENT'); };
    await openKnowledgeBase();
    expect(knowledgeHealth().state).toBe('not-installed');
  });
});
