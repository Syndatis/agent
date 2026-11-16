import type { TodoElement } from './types.js';

export interface TodoGraphIndex {
    byId: Map<string, TodoElement>;
    children: Map<string | null, TodoElement[]>;
    chains: Map<string, TodoElement[]>;
}

export function createGraphIndex(elements: TodoElement[]): TodoGraphIndex {
    const children = new Map<string | null, TodoElement[]>();
    for (const e of elements) {
        const siblings = children.get(e.parent) ?? [];
        siblings.push(e);
        children.set(e.parent, siblings);
    }
    return { byId: new Map(elements.map(e => [e.id, e])), children, chains: new Map() };
}

export function ancestors(elements: TodoElement[], id: string, graph = createGraphIndex(elements)): TodoElement[] {
    const cached = graph.chains.get(id);
    if (cached) return cached;
    const result: TodoElement[] = [];
    const seen = new Set([id]);
    let parent = graph.byId.get(id)?.parent;
    while (parent) {
        if (seen.has(parent)) throw new Error('Hierarchy cycle');
        seen.add(parent);
        const element = graph.byId.get(parent);
        if (!element) throw new Error(`Unknown parent: ${parent}`);
        result.push(element);
        parent = element.parent;
    }
    graph.chains.set(id, result);
    return result;
}

export function inSubtree(elements: TodoElement[], id: string, root: string, graph = createGraphIndex(elements)): boolean {
    return id === root || ancestors(elements, id, graph).some(e => e.id === root);
}

// Start/end edges combine containment and prerequisites in one cycle check.
export function validateGraph(elements: TodoElement[]): void {
    const byId = new Map(elements.map(e => [e.id, e]));
    const chains = new Map<string, TodoElement[]>();
    for (const element of elements) {
        const chain: TodoElement[] = [];
        const seen = new Set([element.id]);
        let parent = element.parent;
        while (parent) {
            if (seen.has(parent)) throw new Error(`Hierarchy cycle involving "${element.title}"`);
            seen.add(parent);
            const next = byId.get(parent);
            if (!next) throw new Error(`Unknown parent of "${element.title}"`);
            chain.push(next);
            if (chain.length >= 8) throw new Error(`Depth exceeds 8: "${element.title}"`);
            parent = next.parent;
        }
        chains.set(element.id, chain);
    }
    const edges = new Map<string, string[]>();
    const edge = (a: string, b: string) => edges.set(a, [...(edges.get(a) ?? []), b]);
    for (const e of elements) {
        const parents = chains.get(e.id)!;
        edge(`${e.id}:s`, `${e.id}:e`);
        if (e.parent) {
            edge(`${e.parent}:s`, `${e.id}:s`);
            edge(`${e.id}:e`, `${e.parent}:e`);
        }
        for (const link of e.requires) {
            const target = byId.get(link.target);
            if (!target) throw new Error(`Unknown or cross-list prerequisite on "${e.title}": ${link.target}`);
            if (target.id === e.id || parents.some(p => p.id === target.id) || chains.get(target.id)!.some(p => p.id === e.id)) {
                throw new Error(`Cycle: "${e.title}" cannot require itself, an ancestor or a descendant ("${target.title}")`);
            }
            edge(`${target.id}:e`, `${e.id}:s`);
        }
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const walk = (id: string): void => {
        if (visiting.has(id)) throw new Error(`Cycle involving "${byId.get(id.slice(0, -2))?.title}"`);
        if (visited.has(id)) return;
        visiting.add(id);
        for (const next of edges.get(id) ?? []) walk(next);
        visiting.delete(id);
        visited.add(id);
    };
    for (const id of edges.keys()) walk(id);
}

export function blockers(elements: TodoElement[], id: string, graph = createGraphIndex(elements)): string[] {
    const e = graph.byId.get(id);
    if (!e) return [];
    return [...new Set([e, ...ancestors(elements, id, graph)].flatMap(e => e.requires.map(r => r.target)))].filter(id => graph.byId.get(id)?.status !== 'finished');
}
