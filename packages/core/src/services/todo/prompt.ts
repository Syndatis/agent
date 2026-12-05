import { ancestors, createGraphIndex } from './graph.js';
import { derive, isClosed } from './model.js';
import type { TodoList } from './types.js';

export const TODO_PROTOCOL = `This session's work plan is the TODO tree, read and changed with todo_list, todo_add and todo_update. Use it for substantive multi-step work, every delegation, and work that outlasts the turn. A direct answer needs no element. Work already assigned uses its existing element.
Add flat items before starting; name parents by title or an earlier item's zero-based position. Use prerequisites for work that must finish first. Start an element when work begins; finish it with the outcome, or postpone, reject or cancel with a reason. Record findings and decisions as notes with todo_update. Parents never finish themselves: confirm the outcome when their children close.
Name work by title in prose, not ids or codes. Use an explicit list when writing outside the session list. Each write needs a receipt; reuse it only to retry the exact same batch. Re-read the list after resume or compaction. Do not keep a second plan in a built-in planner, replies or files.`;

export const TODO_DELEGATE_PROTOCOL = `Read your assigned TODO element, set it in progress, and record findings as notes. Close it with the outcome. This is your caller's plan and you may change any element of this list: mark what your work settles, note what you found, and say what should happen next. Your own new elements go under your assignment. An element another agent has claimed keeps that agent's status until it hands it back. Re-read after resume or compaction. Use todo_update and keep the same receipt for an exact retry.`;

// Render this digest for delivery with an input, never for a system prompt.
export function renderTodoDigest(list: TodoList, options: { assignmentId?: string; now?: number; runningRunIds?: ReadonlySet<string>; otherLists?: TodoList[] } = {}): string {
    const graph = createGraphIndex(list.elements);
    // A delegate reads the whole list: it may change any element of it, so the
    // digest that drives its first step has to show more than its own subtree.
    const elements = list.elements;
    if (!elements.length) return 'TODO: empty.';
    const assignment = graph.byId.get(options.assignmentId ?? '');
    const flags = new Map(elements.map(e => [e.id, derive(list.elements, e, options.now, options.runningRunIds, graph)]));
    const open = elements.filter(e => !isClosed(e.status));
    const lines = [`TODO now (${list.id}: ${open.length} open of ${elements.length}, ${open.filter(e => flags.get(e.id)!.blocked).length} blocked)`];
    if (assignment) lines.unshift(`Your element: ${assignment.title} [${assignment.id}]`);
    const candidates = open.map(e => {
        const f = flags.get(e.id)!;
        const label = e.status === 'in_progress' ? 'Working on' : f.blocked ? 'Blocked' : f.allChildrenClosed ? 'All children closed, confirm outcome' : e.status === 'postponed' ? 'On hold / question' : f.onHold ? 'On hold' : f.stale ? 'Stale' : 'Ready next';
        const priority = e.id === assignment?.id ? 0 : e.status === 'in_progress' ? 1 : f.blocked ? 2 : f.allChildrenClosed || e.status === 'postponed' ? 3 : 4;
        const parents = ancestors(list.elements, e.id, graph).reverse().map(p => p.title);
        const path = [...parents, e.title].join(' › ');
        const context = path.length <= 250 ? path : e.title;
        const reasons = [f.blocked ? `waits for ${f.blockers.map(id => graph.byId.get(id)?.title ?? id).join(', ')}` : '', f.onHold ? 'on hold' : '', f.stale ? 'stale' : ''].filter(Boolean);
        const note = e.status === 'postponed' ? e.notes.at(-1)?.text : undefined;
        const detail = [...reasons, ...(note ? [note] : [])].join('; ');
        const prefix = `${label}: ${context} [${e.id}]`;
        return { priority, line: detail && prefix.length + detail.length < 550 ? `${prefix}: ${detail}` : prefix, position: e.position };
    }).sort((a, b) => a.priority - b.priority || a.position - b.position);
    const suffix = '… Read todo_list for the full outline.';
    let omitted = false;
    let ready = 0;
    for (const candidate of candidates) {
        if (candidate.line.startsWith('Ready next:') && ++ready > 3) { omitted = true; continue; }
        if ([...lines, candidate.line, suffix].join('\n').length > 1200) { omitted = true; continue; }
        lines.push(candidate.line);
    }
    const closed = elements.length - open.length;
    for (const summary of [...(closed ? [`Closed work: ${closed}.`] : []), ...(options.otherLists ?? []).map(other => `${other.scope} plan: ${other.elements.filter(e => !isClosed(e.status)).length} open.`)]) {
        if ([...lines, summary, suffix].join('\n').length <= 1200) lines.push(summary);
        else omitted = true;
    }
    if (omitted) lines.push(suffix);
    return lines.join('\n');
}
