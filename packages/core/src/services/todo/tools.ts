import { z } from 'zod';

import type { Tool, ToolParameter } from '../../classes/LLMExecutor.js';

import { applyCommands, resolveElement, todoCommandSchema } from './commands.js';
import { createGraphIndex, inSubtree } from './graph.js';
import { derive, isClosed } from './model.js';
import type { TodoStore } from './store.js';
import type { TodoActor, TodoBatch, TodoElement, TodoScope } from './types.js';

const listSchema = z.object({
    list: z.string().optional(), root: z.string().optional(), foldClosed: z.boolean().default(true),
    notes: z.enum(['none', 'latest', 'all']).default('latest'), offset: z.number().int().min(0).default(0),
    lineCap: z.number().int().min(1).max(500).default(100),
}).strict();

function parameters(schema: z.ZodType): ToolParameter[] {
    const json = z.toJSONSchema(schema, { io: 'input' }) as { properties: Record<string, Record<string, unknown>>; required?: string[] };
    return Object.entries(json.properties).map(([name, value]) => ({ ...value, name, type: String(value.type ?? 'object'), required: json.required?.includes(name) ?? false }));
}

export function createTodoTools(store: TodoStore, scope: TodoScope, actor: TodoActor, options: { runningRunIds?: () => ReadonlySet<string> } = {}): Tool[] {
    const wrap = (fn: (params: Record<string, unknown>) => Promise<unknown>): Tool['executor'] => async params => {
        try { return JSON.stringify(await fn(params)); }
        catch (error) { return JSON.stringify({ ok: false, errors: [{ item: -1, title: String(params.list ?? scope.defaultList), error: error instanceof Error ? error.message : String(error) }] }); }
    };
    const writeTool = (type: 'add' | 'update'): Tool => {
        const item = type === 'add' ? todoCommandSchema.options[0].omit({ type: true }) : todoCommandSchema.options[1].omit({ type: true });
        const key = type === 'add' ? 'items' : 'changes';
        const schema = z.object({ list: z.string().optional(), receipt: z.string().min(1).max(200), [key]: z.array(item).min(1).max(type === 'add' ? 50 : 40) }).strict();
        return {
            name: `todo_${type}`,
            description: type === 'add'
                ? 'Add flat TODO items atomically. Parent is an exact title, id, or {item: N} naming an earlier zero-based item in this batch. Omitted parent uses the assignment for a delegate. List defaults to the session list. Reuse the same receipt only to retry this exact batch.'
                : 'Update TODO elements atomically: status, note/outcome, fields, parent, position, or prerequisites. References are ids or exact titles. List defaults to the session list. Reuse the receipt for an exact retry. Record reasons when dropping work or removing prerequisites.',
            parameters: parameters(schema),
            executor: wrap(async params => {
                const header = z.object({ list: z.string().optional(), receipt: z.string().min(1).max(200), [key]: z.array(z.unknown()).min(1).max(type === 'add' ? 50 : 40) }).strict().safeParse(params);
                if (!header.success) return { ok: false, errors: header.error.issues.map(issue => ({ item: -1, title: String(params.list ?? scope.defaultList), error: `${issue.path.join('.')}: ${issue.message}` })) };
                const items = (params[key] as unknown[]).map(value => typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value, type } : { type, invalid: value });
                return applyCommands(store, scope, actor, { list: params.list, receipt: params.receipt, items } as TodoBatch);
            }),
        };
    };
    return [{
        name: 'todo_list',
        description: 'Read a paged TODO outline. Reads cover the host-granted lists and are unrestricted by assignment. Optional root, closed-subtree folding, note depth and line cap. nextOffset continues the same revision; restart at offset 0 if rev changes.',
        parameters: parameters(listSchema),
        executor: wrap(async params => {
            const request = listSchema.parse(params);
            const running = options.runningRunIds?.();
            const listId = request.list ?? scope.defaultList;
            if (!(scope.readableLists ?? scope.writableLists).includes(listId)) throw new Error('List is outside the readable scope');
            const list = await store.read(listId);
            const graph = createGraphIndex(list.elements);
            const flagsById = new Map(list.elements.map(e => [e.id, derive(list.elements, e, Date.now(), running, graph)]));
            const root = request.root ? resolveElement(list.elements, request.root) : undefined;
            const visible = root ? list.elements.filter(e => inSubtree(list.elements, e.id, root.id, graph)) : list.elements;
            const lines: string[] = [];
            const walk = (e: TodoElement, depth: number): void => {
                const flags = flagsById.get(e.id)!;
                const labels = [flags.blocked ? `blocked: waits for ${flags.blockers.map(id => resolveElement(list.elements, id).title).join(', ')}` : '', flags.onHold ? 'on hold' : '', flags.allChildrenClosed ? 'all children closed; confirm outcome' : '', flags.stale ? 'stale' : ''].filter(Boolean);
                lines.push(`${'  '.repeat(depth)}${e.status}  ${e.title} [${e.id}]${labels.length ? ` — ${labels.join('; ')}` : ''}`);
                const notes = request.notes === 'all' ? e.notes : request.notes === 'latest' ? e.notes.slice(-1) : [];
                for (const n of notes) {
                    const words = `${n.seq}. ${n.by.label}: ${n.text.replace(/\r?\n/g, ' ')}${n.to ? ` (${n.to})` : ''}`;
                    for (const chunk of words.match(/.{1,240}(?:\s|$)|.{1,240}/g) ?? []) lines.push(`${'  '.repeat(depth + 1)}${chunk.trim()}`);
                }
                if (request.foldClosed && e.id !== root?.id && isClosed(e.status)) return;
                for (const child of (graph.children.get(e.id) ?? []).sort(order)) walk(child, depth + 1);
            };
            for (const e of visible.filter(e => e.id === root?.id || e.parent === null).sort(order)) walk(e, 0);
            const end = request.offset + request.lineCap;
            return { ok: true, list: list.id, rev: list.rev, counts: { total: list.elements.length, open: list.elements.filter(e => !isClosed(e.status)).length, finished: list.elements.filter(e => e.status === 'finished').length, blocked: list.elements.filter(e => flagsById.get(e.id)!.blocked).length }, outline: lines.slice(request.offset, end).join('\n'), nextOffset: end < lines.length ? end : null };
        }),
    }, writeTool('add'), writeTool('update')];
}

function order(a: TodoElement, b: TodoElement): number { return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id); }
