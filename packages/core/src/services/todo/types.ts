export const TODO_STATUSES = ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'rejected', 'cancelled', 'finished'] as const;
export type TodoStatus = typeof TODO_STATUSES[number];
export interface TodoActor { kind: 'user' | 'agent' | 'system'; id: string; label: string; runId?: string }
export interface TodoScope {
    defaultList: string; writableLists: readonly string[]; readableLists?: readonly string[]; requireBinding?: boolean;
    /** Unbound grants per list: add permits creation; other operations restrict edits to others' elements. Omitted lists are unrestricted. */
    operations?: Readonly<Record<string, readonly TodoOperation[]>>;
}
export type TodoOperation = 'add' | 'update' | 'status' | 'note' | 'outcome' | 'move' | 'prerequisite';
export interface TodoBinding { runId: string; list: string; elementId: string; ops: TodoOperation[]; at: string; by: TodoActor }
export interface TodoNote { id: string; seq: number; at: string; by: TodoActor; kind: 'status' | 'note' | 'system'; text: string; from?: TodoStatus; to?: TodoStatus }
export interface TodoPrerequisite { id: string; target: string; by: TodoActor }
export interface TodoElement {
    id: string; title: string; status: TodoStatus; parent: string | null; position: number;
    details?: string; doneWhen?: string; outcome?: string; requires: TodoPrerequisite[]; notes: TodoNote[];
    owner?: TodoActor; committed: boolean; origin: 'agent' | 'user' | 'system';
    createdBy: TodoActor; createdAt: string; updatedAt: string; statusSince: string;
}
export interface TodoList { id: string; scope: 'session' | 'task' | 'project'; ownerId: string; rev: number; elements: TodoElement[] }
export interface TodoDerived { blocked: boolean; blockers: string[]; onHold: boolean; allChildrenClosed: boolean; stale: boolean }
export type TodoParent = string | null | { item: number };
export interface TodoAdd { type: 'add'; title: string; parent?: TodoParent; position?: number; details?: string; doneWhen?: string; status?: TodoStatus; note?: string; requires?: string[] }
export interface TodoUpdate { type: 'update'; ref: string; status?: TodoStatus; note?: string; outcome?: string; title?: string; details?: string; doneWhen?: string; parent?: string | null; position?: number; addRequires?: string[]; removeRequires?: string[] }
export interface TodoBind { type: 'bind'; runId: string; ref: string; ops: TodoOperation[] }
export type TodoCommand = TodoAdd | TodoUpdate | TodoBind;
export interface TodoBatch { list?: string; receipt: string; items: TodoCommand[] }
export interface TodoFailure { item: number; title: string; error: string }
/** A replay preserves the original acknowledgement's rev and titles; currentRev is the revision to refetch. */
export type TodoResult = { ok: true; list: string; rev: number; replayed: boolean; currentRev?: number; added: {id: string; title: string}[]; changed: {id: string; title: string}[]; warnings: string[] } | { ok: false; errors: TodoFailure[] };
export interface TodoChange { seq: number; list: string; rev: number; at: string; kind: string; by: TodoActor }
