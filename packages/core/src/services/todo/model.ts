import { ancestors, blockers, createGraphIndex, type TodoGraphIndex } from './graph.js';
import { type TodoActor, type TodoDerived, type TodoElement, type TodoStatus } from './types.js';

export const isClosed = (status: TodoStatus): boolean => ['rejected', 'cancelled', 'finished'].includes(status);
export function validateTitle(title: string): void {
    const value = title.trim();
    const code = '[a-z]+(?:-?\\d+)';
    const coded = new RegExp(`^(?:${code}$|${code}\\s*(?:[:,/]|[.–—-](?=\\s|$))|[\\[(]${code}[\\])](?:\\s|$))`, 'i');
    if (coded.test(value) || /^(?:(?:step|phase|task|item|part|stage)\s*\d+(?:$|[\s:.)–—-])|\d+(?:$|[.)]\s))/i.test(value)) {
        throw new Error('Name the work, not a code or ordinal: "B6: parser" → "Rewrite the parser"');
    }
    if (/[\r\n]/.test(title)) throw new Error('Title must fit on one line');
    if (title.trim().length < 3 || title.length > 120) throw new Error('Title must contain 3 to 120 characters');
}

export function sameActor(a: TodoActor, b: TodoActor): boolean {
    return a.kind === b.kind && a.id === b.id && a.runId === b.runId;
}

export function hasWorkHistory(element: TodoElement): boolean {
    return element.committed || element.status === 'in_progress' || element.status === 'finished' || element.notes.some(n => n.to === 'in_progress' || n.to === 'finished' || n.to === 'planned');
}

export function transition(element: TodoElement, to: TodoStatus, actor: TodoActor, note?: string): { status: TodoStatus; warnings: string[] } {
    const from = element.status;
    const warnings: string[] = [];
    if ((from !== to || to === 'in_progress') && element.owner && actor.kind === 'agent' && !sameActor(element.owner, actor)) {
        throw new Error(`"${element.title}" is owned by ${element.owner.label} (${element.owner.runId ?? element.owner.id})`);
    }
    if (from !== to && (to === 'postponed' || to === 'rejected' || to === 'cancelled' ||
        (from === 'in_progress' && ['new', 'scoped', 'planned'].includes(to))) && !note?.trim()) {
        throw new Error(`A reason is required for ${from} → ${to}`);
    }
    if ((to === 'scoped' || to === 'planned') && !element.doneWhen?.trim()) warnings.push(`"${element.title}": ${to} without done-when`);
    if (isClosed(from) && !isClosed(to)) warnings.push(`Reopening "${element.title}"`);
    if (from === 'postponed' && to === 'finished') warnings.push(`"${element.title}": postponed to finished`);
    let status = to;
    if (from !== to && (to === 'rejected' || to === 'cancelled')) {
        status = hasWorkHistory(element) ? 'cancelled' : to;
        if (status !== to) warnings.push(`"${element.title}" recorded as cancelled: previously planned, started or finished`);
    }
    return { status, warnings };
}

export function derive(elements: TodoElement[], element: TodoElement, now = Date.now(), runningRunIds?: ReadonlySet<string>, graph: TodoGraphIndex = createGraphIndex(elements)): TodoDerived {
    const open = !isClosed(element.status);
    const blockedBy = open ? blockers(elements, element.id, graph) : [];
    const children = graph.children.get(element.id) ?? [];
    return {
        blocked: blockedBy.length > 0, blockers: blockedBy,
        onHold: open && ancestors(elements, element.id, graph).some(e => e.status === 'postponed'),
        allChildrenClosed: !isClosed(element.status) && children.length > 0 && children.every(e => isClosed(e.status)),
        stale: element.owner !== undefined && runningRunIds !== undefined && element.status === 'in_progress' && now - Date.parse(element.updatedAt) >= 2 * 60 * 60 * 1000 &&
            !runningRunIds.has(element.owner?.runId ?? element.owner?.id ?? ''),
    };
}
