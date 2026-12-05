import type { TodoOperation } from './types.js';

/**
 * What a delegate's binding grants it, and what a delegate with no binding is
 * granted in the one list it was handed. `bind` is not here: only an
 * unconfined user or system actor may hand a run its assignment.
 */
export const DELEGATE_OPERATIONS: TodoOperation[] = ['add', 'update', 'status', 'note', 'outcome', 'move', 'prerequisite'];
