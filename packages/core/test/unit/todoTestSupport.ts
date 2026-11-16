import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyCommands } from '../../src/services/todo/commands.js';
import { openTodoStore } from '../../src/services/todo/store.js';
import type { TodoActor, TodoCommand, TodoResult } from '../../src/services/todo/types.js';

export const root = fileURLToPath(new URL('../../../../', import.meta.url));
export const scope = { defaultList: 'session:test', writableLists: ['session:test', 'project:test'], requireBinding: false };
export const actor: TodoActor = { kind: 'agent', id: 'planner', label: 'Planner', runId: 'run-planner' };
export const user: TodoActor = { kind: 'user', id: 'user', label: 'User' };
export async function fixture() {
    const base = join(root, 'packages/core/.synagent/scratch/todo-review');
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, 'test-'));
    const path = join(directory, 'todos.sqlite');
    const store = await openTodoStore(path);
    return { directory, path, store,
        apply: (items: TodoCommand[], by = actor, receipt: string = randomUUID()) => applyCommands(store, scope, by, { receipt, items }),
        cleanup: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); },
    };
}
export function success(result: TodoResult): asserts result is Extract<TodoResult, {ok: true}> {
    if (!result.ok) throw new Error(JSON.stringify(result));
}
