/**
 * An interpreter for the subset of JavaScript workflow expressions use, run
 * without handing the expression any way into the host.
 *
 * Expressions come from workflow definitions, which a model can write
 * (`run_adhoc_workflow`), so they are untrusted. `new Function` or `node:vm`
 * is no boundary: any host object reachable from the expression leads, by its
 * `constructor` chain, to the host's `Function` and from there to `process`.
 * Here the expression is parsed and walked by this module; it reaches only
 * the values it is given and the built-ins listed below, it cannot read the
 * properties that lead to constructors and prototypes, it can call only
 * functions on an allow-list or its own, and it cannot change a built-in.
 *
 * The walk counts its steps, so a loop that never ends is stopped at the
 * deadline instead of freezing the event loop, and sizes are capped so one
 * expression cannot exhaust memory.
 *
 * Supported: literals (numbers, strings, template literals), array and object
 * literals with spread, member access (with `?.`), calls, `new` of the listed
 * constructors, arrow and `function` expressions, destructuring, every
 * operator but `delete`, and in function bodies `const` / `let` / `var`,
 * `if`, `for` (classic, `of`, `in`), `while`, `do`, `break`, `continue`,
 * `return`, `throw` and `try`. Not supported: regular expressions (a pattern
 * could backtrack past any deadline), `this`, classes, generators, `async`,
 * getters and setters.
 */

/** A failure of the expression itself: a syntax error, a refused operation, the deadline. */
export class SafeExpressionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SafeExpressionError';
    }
}

export interface SafeEvaluateOptions {
    /** Wall-clock budget (default 5 s). */
    timeoutMs?: number;
    /** Steps the walk may take (default 5,000,000). */
    maxSteps?: number;
}

/** The longest string an expression may build. */
const MAX_STRING = 10 * 1024 * 1024;
/** The longest array an expression may build. */
const MAX_ARRAY = 1_000_000;
/** How deeply the expression's own functions may call one another. */
const MAX_CALL_DEPTH = 200;

/** Properties that lead from a value to a constructor, a prototype or the call stack. */
const BLOCKED_PROPERTIES = new Set([
    'constructor', '__proto__', 'prototype', '__defineGetter__', '__defineSetter__',
    '__lookupGetter__', '__lookupSetter__', 'caller', 'callee', 'arguments',
]);

// ---------------------------------------------------------------------------
// Built-ins
// ---------------------------------------------------------------------------

const ERROR_TYPES = { Error, TypeError, RangeError, ReferenceError, SyntaxError } as const;

/** Constructors `new` may be applied to. */
const CONSTRUCTIBLE = new Set<unknown>([Date, Set, Map, ...Object.values(ERROR_TYPES)]);

/** Every native function an expression may call, by identity. */
const ALLOWED_NATIVES = new WeakSet<object>();
function allowMethods(target: object, except: string[] = []): void {
    for (const key of Object.getOwnPropertyNames(target)) {
        if (key === 'constructor' || except.includes(key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(target, key);
        if (typeof descriptor?.value === 'function') ALLOWED_NATIVES.add(descriptor.value);
    }
}
// Methods that turn a string argument into a regular expression are left out (backtracking).
allowMethods(String.prototype, ['match', 'matchAll', 'search']);
allowMethods(Array.prototype);
allowMethods(Number.prototype);
allowMethods(Boolean.prototype);
allowMethods(Date.prototype);
allowMethods(Map.prototype);
allowMethods(Set.prototype);
allowMethods(Error.prototype);
for (const key of ['hasOwnProperty', 'toString', 'valueOf', 'toLocaleString', 'propertyIsEnumerable']) {
    ALLOWED_NATIVES.add((Object.prototype as unknown as Record<string, () => unknown>)[key]);
}
allowMethods(Math);
for (const fn of [
    JSON.parse, JSON.stringify,
    Object.keys, Object.values, Object.entries, Object.fromEntries, Object.hasOwn, Object.is,
    Array.isArray, Array.of,
    Number.isInteger, Number.isFinite, Number.isNaN, Number.isSafeInteger, Number.parseFloat, Number.parseInt,
    String.fromCharCode, String.fromCodePoint,
    Date.now, Date.parse, Date.UTC,
    parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    String, Number, Boolean,
    ...Object.values(ERROR_TYPES),
]) ALLOWED_NATIVES.add(fn);
// Iterating a Map, a Set or an array by hand.
for (const iterable of [[], new Map(), new Set(), '']) {
    const iterator = (iterable as Iterable<unknown>)[Symbol.iterator]();
    ALLOWED_NATIVES.add(Object.getPrototypeOf(iterator).next);
}

/** The guarded stand-ins for natives whose arguments can allocate without bound. */
function capLength(n: unknown, what: string): void {
    if (typeof n === 'number' && n > MAX_ARRAY) throw new SafeExpressionError(`${what} is limited to ${MAX_ARRAY} elements`);
}
const safeArray = new Proxy(Array, {
    apply: (target, _this, args) => { if (args.length === 1) capLength(args[0], 'Array(n)'); return Reflect.apply(target, undefined, args); },
    construct: (target, args) => { if (args.length === 1) capLength(args[0], 'new Array(n)'); return Reflect.construct(target, args); },
    get: (target, key) => (key === 'from' ? safeArrayFrom : Reflect.get(target, key)),
});
function safeArrayFrom(source: unknown, map?: (value: unknown, index: number) => unknown): unknown[] {
    const length = (source as { length?: unknown } | null)?.length;
    capLength(length, 'Array.from');
    return map ? Array.from(source as ArrayLike<unknown>, map) : Array.from(source as ArrayLike<unknown>);
}
function safeObjectAssign(target: unknown, ...sources: unknown[]): unknown {
    assertWritable(target);
    return Object.assign(target as object, ...sources);
}
const safeObject = new Proxy(Object, {
    get: (target, key) => (key === 'assign' ? safeObjectAssign : Reflect.get(target, key)),
});
for (const fn of [safeArrayFrom, safeObjectAssign]) ALLOWED_NATIVES.add(fn);
CONSTRUCTIBLE.add(safeArray);
ALLOWED_NATIVES.add(safeArray);

/** Checks made before a native that can allocate without bound runs. */
const PRECHECKS = new Map<unknown, (receiver: unknown, args: unknown[]) => void>([
    [String.prototype.repeat, (receiver, [count]) => {
        if (typeof count === 'number' && String(receiver).length * count > MAX_STRING) throw new SafeExpressionError('repeat() would build a string over the size limit');
    }],
    [String.prototype.padStart, (_receiver, [length]) => {
        if (typeof length === 'number' && length > MAX_STRING) throw new SafeExpressionError('padStart() would build a string over the size limit');
    }],
    [String.prototype.padEnd, (_receiver, [length]) => {
        if (typeof length === 'number' && length > MAX_STRING) throw new SafeExpressionError('padEnd() would build a string over the size limit');
    }],
]);

const GLOBALS: Record<string, unknown> = {
    JSON, Math, Date, Array: safeArray, Object: safeObject, String, Number, Boolean, Set, Map,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    undefined, NaN, Infinity,
    ...ERROR_TYPES,
};

/** Objects an expression may not change: the built-ins it is given. */
const PROTECTED = new WeakSet<object>([JSON, Math, Date, Array, Object, String, Number, Boolean, Set, Map, ...Object.values(ERROR_TYPES)]);

function assertWritable(target: unknown): void {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return;
    if (typeof target === 'function' || PROTECTED.has(target as object) || Object.isFrozen(target)) {
        throw new SafeExpressionError('built-ins and read-only values cannot be changed');
    }
}

/** Mark values the caller hands in as read-only (`params`, `memory` views). */
export function protect<T extends object>(value: T): T {
    PROTECTED.add(value);
    return value;
}

/** Allow the expression to call a function the caller provides (a view's `get`). */
export function allowFunction<T extends (...args: never[]) => unknown>(fn: T): T {
    ALLOWED_NATIVES.add(fn);
    return fn;
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

type Token =
    | { type: 'num'; value: number; pos: number }
    | { type: 'str'; value: string; pos: number }
    | { type: 'template'; quasis: string[]; expressions: string[]; pos: number }
    | { type: 'name'; value: string; pos: number }
    | { type: 'punc'; value: string; pos: number }
    | { type: 'eof'; pos: number };

const PUNCTUATORS = [
    '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
    '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=',
    '&=', '|=', '^=', '**', '<<', '>>',
    '{', '}', '(', ')', '[', ']', ';', ',', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '?', ':', '=', '.',
];

function syntaxError(message: string, pos: number): SafeExpressionError {
    return new SafeExpressionError(`${message} (at ${pos})`);
}

/** Read a quoted string or a template chunk's escapes. */
function readEscape(src: string, i: number): { text: string; next: number } {
    const c = src[i];
    switch (c) {
        case 'n': return { text: '\n', next: i + 1 };
        case 't': return { text: '\t', next: i + 1 };
        case 'r': return { text: '\r', next: i + 1 };
        case 'b': return { text: '\b', next: i + 1 };
        case 'f': return { text: '\f', next: i + 1 };
        case 'v': return { text: '\v', next: i + 1 };
        case '0': if (!/[0-9]/.test(src[i + 1] ?? '')) return { text: '\0', next: i + 1 }; break;
        case 'x': {
            const hex = src.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw syntaxError('bad \\x escape', i);
            return { text: String.fromCharCode(parseInt(hex, 16)), next: i + 3 };
        }
        case 'u': {
            if (src[i + 1] === '{') {
                const end = src.indexOf('}', i + 2);
                const hex = src.slice(i + 2, end);
                if (end < 0 || !/^[0-9a-fA-F]{1,6}$/.test(hex)) throw syntaxError('bad \\u{} escape', i);
                return { text: String.fromCodePoint(parseInt(hex, 16)), next: end + 1 };
            }
            const hex = src.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw syntaxError('bad \\u escape', i);
            return { text: String.fromCharCode(parseInt(hex, 16)), next: i + 5 };
        }
        case '\r': return { text: '', next: src[i + 1] === '\n' ? i + 2 : i + 1 };
        case '\n': return { text: '', next: i + 1 };
        default: break;
    }
    return { text: c ?? '', next: i + 1 };
}

/** The end of a `${...}` substitution starting at `i` (just past `${`), skipping nested strings and braces. */
function substitutionEnd(src: string, i: number): number {
    let depth = 0;
    while (i < src.length) {
        const c = src[i];
        if (c === '\'' || c === '"') {
            i++;
            while (i < src.length && src[i] !== c) i += src[i] === '\\' ? 2 : 1;
            i++;
            continue;
        }
        if (c === '`') {
            i = templateEnd(src, i + 1);
            continue;
        }
        if (c === '{') depth++;
        if (c === '}') {
            if (depth === 0) return i;
            depth--;
        }
        i++;
    }
    throw syntaxError('unterminated template substitution', i);
}

/** Past the closing backtick of a template starting just after its opening one. */
function templateEnd(src: string, i: number): number {
    while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '`') return i + 1;
        if (src[i] === '$' && src[i + 1] === '{') { i = substitutionEnd(src, i + 2) + 1; continue; }
        i++;
    }
    throw syntaxError('unterminated template literal', i);
}

function tokenize(src: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < src.length) {
        const c = src[i];
        if (/\s/.test(c)) { i++; continue; }
        if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') {
            const end = src.indexOf('*/', i + 2);
            if (end < 0) throw syntaxError('unterminated comment', i);
            i = end + 2;
            continue;
        }
        const start = i;
        if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
            const match = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/.exec(src.slice(i));
            if (!match) throw syntaxError('bad number', i);
            const text = match[0].replace(/_/g, '');
            tokens.push({ type: 'num', value: /^0[oObB]/.test(text) ? parseInt(text.slice(2), /^0[oO]/.test(text) ? 8 : 2) : Number(text), pos: start });
            i += match[0].length;
            continue;
        }
        if (/[A-Za-z_$]/.test(c)) {
            const match = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))!;
            tokens.push({ type: 'name', value: match[0], pos: start });
            i += match[0].length;
            continue;
        }
        if (c === '\'' || c === '"') {
            let text = '';
            i++;
            while (i < src.length && src[i] !== c) {
                if (src[i] === '\\') {
                    const escape = readEscape(src, i + 1);
                    text += escape.text;
                    i = escape.next;
                } else if (src[i] === '\n') {
                    throw syntaxError('unterminated string', start);
                } else {
                    text += src[i++];
                }
            }
            if (src[i] !== c) throw syntaxError('unterminated string', start);
            i++;
            tokens.push({ type: 'str', value: text, pos: start });
            continue;
        }
        if (c === '`') {
            const quasis: string[] = [];
            const expressions: string[] = [];
            let text = '';
            i++;
            for (;;) {
                if (i >= src.length) throw syntaxError('unterminated template literal', start);
                if (src[i] === '`') { i++; break; }
                if (src[i] === '\\') {
                    const escape = readEscape(src, i + 1);
                    text += escape.text;
                    i = escape.next;
                    continue;
                }
                if (src[i] === '$' && src[i + 1] === '{') {
                    const end = substitutionEnd(src, i + 2);
                    quasis.push(text);
                    text = '';
                    expressions.push(src.slice(i + 2, end));
                    i = end + 1;
                    continue;
                }
                text += src[i++];
            }
            quasis.push(text);
            tokens.push({ type: 'template', quasis, expressions, pos: start });
            continue;
        }
        const punc = PUNCTUATORS.find((p) => src.startsWith(p, i));
        if (!punc) throw syntaxError(`unexpected character '${c}'`, i);
        // `?.5` is a conditional and a number, not optional chaining.
        if (punc === '?.' && /[0-9]/.test(src[i + 2] ?? '')) {
            tokens.push({ type: 'punc', value: '?', pos: start });
            i += 1;
            continue;
        }
        tokens.push({ type: 'punc', value: punc, pos: start });
        i += punc.length;
    }
    tokens.push({ type: 'eof', pos: src.length });
    return tokens;
}

// ---------------------------------------------------------------------------
// Syntax tree
// ---------------------------------------------------------------------------

type Pattern =
    | { type: 'Identifier'; name: string }
    | { type: 'ArrayPattern'; elements: Array<Pattern | null>; rest?: Pattern }
    | { type: 'ObjectPattern'; properties: Array<{ key: Node; computed: boolean; value: Pattern }>; rest?: Pattern }
    | { type: 'AssignmentPattern'; left: Pattern; right: Node };

type Fn = { params: Pattern[]; rest?: Pattern; body: Node; expression: boolean; name?: string };

type Node =
    | { type: 'Literal'; value: unknown }
    | { type: 'Template'; quasis: string[]; expressions: Node[] }
    | { type: 'Identifier'; name: string }
    | { type: 'Array'; elements: Array<Node | { type: 'Spread'; argument: Node }> }
    | { type: 'Object'; properties: Array<{ kind: 'prop'; key: Node; computed: boolean; value: Node } | { kind: 'spread'; argument: Node }> }
    | { type: 'Member'; object: Node; property: Node; computed: boolean; optional: boolean }
    | { type: 'Call'; callee: Node; args: Array<Node | { type: 'Spread'; argument: Node }>; optional: boolean }
    | { type: 'New'; callee: Node; args: Array<Node | { type: 'Spread'; argument: Node }> }
    | { type: 'Unary'; operator: string; argument: Node }
    | { type: 'Update'; operator: string; prefix: boolean; argument: Node }
    | { type: 'Binary'; operator: string; left: Node; right: Node }
    | { type: 'Logical'; operator: string; left: Node; right: Node }
    | { type: 'Conditional'; test: Node; consequent: Node; alternate: Node }
    | { type: 'Assign'; operator: string; target: Node | Pattern; value: Node }
    | { type: 'Sequence'; expressions: Node[] }
    | { type: 'Function'; fn: Fn }
    | { type: 'Spread'; argument: Node }
    // Statements
    | { type: 'Block'; body: Node[] }
    | { type: 'Declare'; kind: string; declarations: Array<{ id: Pattern; init?: Node }> }
    | { type: 'Expression'; expression: Node }
    | { type: 'Return'; argument?: Node }
    | { type: 'If'; test: Node; consequent: Node; alternate?: Node }
    | { type: 'For'; init?: Node; test?: Node; update?: Node; body: Node }
    | { type: 'ForOf'; kind: string | null; left: Pattern | Node; right: Node; body: Node; of: boolean }
    | { type: 'While'; test: Node; body: Node; doWhile: boolean }
    | { type: 'Break' }
    | { type: 'Continue' }
    | { type: 'Throw'; argument: Node }
    | { type: 'Try'; block: Node; param?: Pattern; handler?: Node; finalizer?: Node }
    | { type: 'Empty' };

const BINARY_PRECEDENCE: Record<string, number> = {
    '??': 1, '||': 2, '&&': 3, '|': 4, '^': 5, '&': 6,
    '==': 7, '!=': 7, '===': 7, '!==': 7,
    '<': 8, '>': 8, '<=': 8, '>=': 8, 'instanceof': 8, 'in': 8,
    '<<': 9, '>>': 9, '>>>': 9, '+': 10, '-': 10, '*': 11, '/': 11, '%': 11, '**': 12,
};
const ASSIGNMENT_OPERATORS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=']);
const UNSUPPORTED_WORDS = new Set(['this', 'class', 'async', 'await', 'yield', 'import', 'export', 'super', 'with', 'delete', 'debugger', 'switch', 'eval', 'arguments']);

class Parser {
    private index = 0;
    constructor(private readonly tokens: Token[]) {}

    private peek(offset = 0): Token { return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)]; }
    private next(): Token { return this.tokens[this.index++]; }
    private is(value: string, offset = 0): boolean {
        const token = this.peek(offset);
        return (token.type === 'punc' || token.type === 'name') && token.value === value;
    }
    private eat(value: string): boolean {
        if (!this.is(value)) return false;
        this.index++;
        return true;
    }
    private expect(value: string): void {
        if (!this.eat(value)) throw syntaxError(`expected '${value}'`, this.peek().pos);
    }
    private name(): string {
        const token = this.next();
        if (token.type !== 'name') throw syntaxError('expected a name', token.pos);
        if (UNSUPPORTED_WORDS.has(token.value)) throw syntaxError(`'${token.value}' is not available in workflow expressions`, token.pos);
        return token.value;
    }

    parseProgram(): Node {
        const expression = this.parseExpression();
        while (this.eat(';')) { /* trailing semicolons */ }
        if (this.peek().type !== 'eof') throw syntaxError('unexpected input after the expression', this.peek().pos);
        return expression;
    }

    parseExpression(): Node {
        const first = this.parseAssignment();
        if (!this.is(',')) return first;
        const expressions = [first];
        while (this.eat(',')) expressions.push(this.parseAssignment());
        return { type: 'Sequence', expressions };
    }

    private isArrowAhead(): boolean {
        // `name =>` or `( ... ) =>`
        if (this.peek().type === 'name' && this.is('=>', 1)) return true;
        if (!this.is('(')) return false;
        let depth = 0;
        for (let i = this.index; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            if (token.type === 'punc' && (token.value === '(' || token.value === '[' || token.value === '{')) depth++;
            if (token.type === 'punc' && (token.value === ')' || token.value === ']' || token.value === '}')) {
                depth--;
                if (depth === 0) {
                    const after = this.tokens[i + 1];
                    return after?.type === 'punc' && after.value === '=>';
                }
            }
            if (token.type === 'eof') return false;
        }
        return false;
    }

    parseAssignment(): Node {
        if (this.isArrowAhead()) return this.parseArrow();
        const left = this.parseConditional();
        const token = this.peek();
        if (token.type === 'punc' && ASSIGNMENT_OPERATORS.has(token.value)) {
            this.next();
            const target = token.value === '=' && (left.type === 'Array' || left.type === 'Object') ? this.toPattern(left) : left;
            if (target.type !== 'Identifier' && target.type !== 'Member' && target.type !== 'ArrayPattern' && target.type !== 'ObjectPattern') {
                throw syntaxError('invalid assignment target', token.pos);
            }
            return { type: 'Assign', operator: token.value, target, value: this.parseAssignment() };
        }
        return left;
    }

    private parseArrow(): Node {
        const params: Pattern[] = [];
        let rest: Pattern | undefined;
        if (this.peek().type === 'name') {
            params.push({ type: 'Identifier', name: this.name() });
        } else {
            this.expect('(');
            while (!this.is(')')) {
                if (this.eat('...')) { rest = this.parseBindingTarget(); break; }
                params.push(this.parseBindingElement());
                if (!this.eat(',')) break;
            }
            this.expect(')');
        }
        this.expect('=>');
        if (this.is('{')) return { type: 'Function', fn: { params, rest, body: this.parseBlock(), expression: false } };
        return { type: 'Function', fn: { params, rest, body: this.parseAssignment(), expression: true } };
    }

    private parseFunction(): Node {
        this.expect('function');
        const name = this.peek().type === 'name' && !this.is('(') ? this.name() : undefined;
        this.expect('(');
        const params: Pattern[] = [];
        let rest: Pattern | undefined;
        while (!this.is(')')) {
            if (this.eat('...')) { rest = this.parseBindingTarget(); break; }
            params.push(this.parseBindingElement());
            if (!this.eat(',')) break;
        }
        this.expect(')');
        return { type: 'Function', fn: { params, rest, body: this.parseBlock(), expression: false, name } };
    }

    private parseBindingElement(): Pattern {
        const target = this.parseBindingTarget();
        if (this.eat('=')) return { type: 'AssignmentPattern', left: target, right: this.parseAssignment() };
        return target;
    }

    private parseBindingTarget(): Pattern {
        if (this.eat('[')) {
            const elements: Array<Pattern | null> = [];
            let rest: Pattern | undefined;
            while (!this.is(']')) {
                if (this.is(',')) { this.next(); elements.push(null); continue; }
                if (this.eat('...')) { rest = this.parseBindingTarget(); break; }
                elements.push(this.parseBindingElement());
                if (!this.eat(',')) break;
            }
            this.expect(']');
            return { type: 'ArrayPattern', elements, rest };
        }
        if (this.eat('{')) {
            const properties: Array<{ key: Node; computed: boolean; value: Pattern }> = [];
            let rest: Pattern | undefined;
            while (!this.is('}')) {
                if (this.eat('...')) { rest = this.parseBindingTarget(); break; }
                const { key, computed, shorthand } = this.parsePropertyKey();
                let value: Pattern;
                if (this.eat(':')) value = this.parseBindingElement();
                else {
                    if (!shorthand) throw syntaxError('expected ":"', this.peek().pos);
                    value = { type: 'Identifier', name: shorthand };
                    if (this.eat('=')) value = { type: 'AssignmentPattern', left: value, right: this.parseAssignment() };
                }
                properties.push({ key, computed, value });
                if (!this.eat(',')) break;
            }
            this.expect('}');
            return { type: 'ObjectPattern', properties, rest };
        }
        return { type: 'Identifier', name: this.name() };
    }

    /** An array or object literal on the left of `=`, read as a pattern. */
    private toPattern(node: Node): Pattern {
        switch (node.type) {
            case 'Identifier': return node;
            case 'Assign':
                if (node.operator === '=') return { type: 'AssignmentPattern', left: this.toPattern(node.target as Node), right: node.value };
                break;
            case 'Array': {
                const elements: Array<Pattern | null> = [];
                let rest: Pattern | undefined;
                for (const element of node.elements) {
                    if (element.type === 'Spread') rest = this.toPattern(element.argument);
                    else elements.push(this.toPattern(element));
                }
                return { type: 'ArrayPattern', elements, rest };
            }
            case 'Object': {
                const properties: Array<{ key: Node; computed: boolean; value: Pattern }> = [];
                let rest: Pattern | undefined;
                for (const property of node.properties) {
                    if (property.kind === 'spread') rest = this.toPattern(property.argument);
                    else properties.push({ key: property.key, computed: property.computed, value: this.toPattern(property.value) });
                }
                return { type: 'ObjectPattern', properties, rest };
            }
            default: break;
        }
        throw syntaxError('invalid destructuring target', this.peek().pos);
    }

    private parseConditional(): Node {
        const test = this.parseBinary(0);
        if (!this.eat('?')) return test;
        const consequent = this.parseAssignment();
        this.expect(':');
        return { type: 'Conditional', test, consequent, alternate: this.parseAssignment() };
    }

    private parseBinary(minPrecedence: number): Node {
        let left = this.parseUnary();
        for (;;) {
            const token = this.peek();
            const operator = token.type === 'punc' || token.type === 'name' ? token.value : '';
            const precedence = BINARY_PRECEDENCE[operator];
            if (precedence === undefined || precedence <= minPrecedence) return left;
            this.next();
            // `**` is right-associative.
            const right = this.parseBinary(operator === '**' ? precedence - 1 : precedence);
            left = operator === '&&' || operator === '||' || operator === '??'
                ? { type: 'Logical', operator, left, right }
                : { type: 'Binary', operator, left, right };
        }
    }

    private parseUnary(): Node {
        const token = this.peek();
        if (token.type === 'punc' && ['!', '-', '+', '~'].includes(token.value)) {
            this.next();
            return { type: 'Unary', operator: token.value, argument: this.parseUnary() };
        }
        if (token.type === 'name' && (token.value === 'typeof' || token.value === 'void')) {
            this.next();
            return { type: 'Unary', operator: token.value, argument: this.parseUnary() };
        }
        if (token.type === 'punc' && (token.value === '++' || token.value === '--')) {
            this.next();
            return { type: 'Update', operator: token.value, prefix: true, argument: this.parseUnary() };
        }
        const expression = this.parsePostfix();
        const after = this.peek();
        if (after.type === 'punc' && (after.value === '++' || after.value === '--')) {
            this.next();
            return { type: 'Update', operator: after.value, prefix: false, argument: expression };
        }
        return expression;
    }

    private parseArguments(): Array<Node | { type: 'Spread'; argument: Node }> {
        const args: Array<Node | { type: 'Spread'; argument: Node }> = [];
        this.expect('(');
        while (!this.is(')')) {
            if (this.eat('...')) args.push({ type: 'Spread', argument: this.parseAssignment() });
            else args.push(this.parseAssignment());
            if (!this.eat(',')) break;
        }
        this.expect(')');
        return args;
    }

    private parsePostfix(): Node {
        let node: Node;
        if (this.eat('new')) {
            const callee = this.parseMemberOnly();
            node = { type: 'New', callee, args: this.is('(') ? this.parseArguments() : [] };
        } else {
            node = this.parsePrimary();
        }
        for (;;) {
            if (this.eat('.')) {
                node = { type: 'Member', object: node, property: { type: 'Literal', value: this.propertyName() }, computed: false, optional: false };
            } else if (this.is('?.')) {
                this.next();
                if (this.is('(')) node = { type: 'Call', callee: node, args: this.parseArguments(), optional: true };
                else if (this.eat('[')) {
                    const property = this.parseExpression();
                    this.expect(']');
                    node = { type: 'Member', object: node, property, computed: true, optional: true };
                } else {
                    node = { type: 'Member', object: node, property: { type: 'Literal', value: this.propertyName() }, computed: false, optional: true };
                }
            } else if (this.eat('[')) {
                const property = this.parseExpression();
                this.expect(']');
                node = { type: 'Member', object: node, property, computed: true, optional: false };
            } else if (this.is('(')) {
                node = { type: 'Call', callee: node, args: this.parseArguments(), optional: false };
            } else if (this.peek().type === 'template') {
                throw syntaxError('tagged templates are not available in workflow expressions', this.peek().pos);
            } else {
                return node;
            }
        }
    }

    /** The callee of `new`: a name and member accesses, without calls. */
    private parseMemberOnly(): Node {
        let node: Node = { type: 'Identifier', name: this.name() };
        while (this.eat('.')) {
            node = { type: 'Member', object: node, property: { type: 'Literal', value: this.propertyName() }, computed: false, optional: false };
        }
        return node;
    }

    /** A name after `.`: any word, keywords included. */
    private propertyName(): string {
        const token = this.next();
        if (token.type !== 'name') throw syntaxError('expected a property name', token.pos);
        return token.value;
    }

    private parsePropertyKey(): { key: Node; computed: boolean; shorthand?: string } {
        const token = this.next();
        if (token.type === 'punc' && token.value === '[') {
            const key = this.parseAssignment();
            this.expect(']');
            return { key, computed: true };
        }
        if (token.type === 'name') return { key: { type: 'Literal', value: token.value }, computed: false, shorthand: token.value };
        if (token.type === 'str') return { key: { type: 'Literal', value: token.value }, computed: false };
        if (token.type === 'num') return { key: { type: 'Literal', value: String(token.value) }, computed: false };
        throw syntaxError('expected a property key', token.pos);
    }

    private parsePrimary(): Node {
        const token = this.peek();
        switch (token.type) {
            case 'num':
            case 'str':
                this.next();
                return { type: 'Literal', value: token.value };
            case 'template':
                this.next();
                return {
                    type: 'Template',
                    quasis: token.quasis,
                    expressions: token.expressions.map((source) => new Parser(tokenize(source)).parseProgram()),
                };
            case 'name': {
                if (token.value === 'true' || token.value === 'false') { this.next(); return { type: 'Literal', value: token.value === 'true' }; }
                if (token.value === 'null') { this.next(); return { type: 'Literal', value: null }; }
                if (token.value === 'function') return this.parseFunction();
                return { type: 'Identifier', name: this.name() };
            }
            case 'punc':
                if (token.value === '(') {
                    this.next();
                    const expression = this.parseExpression();
                    this.expect(')');
                    return expression;
                }
                if (token.value === '[') {
                    this.next();
                    const elements: Array<Node | { type: 'Spread'; argument: Node }> = [];
                    while (!this.is(']')) {
                        if (this.is(',')) { this.next(); elements.push({ type: 'Literal', value: undefined }); continue; }
                        if (this.eat('...')) elements.push({ type: 'Spread', argument: this.parseAssignment() });
                        else elements.push(this.parseAssignment());
                        if (!this.eat(',')) break;
                    }
                    this.expect(']');
                    return { type: 'Array', elements };
                }
                if (token.value === '{') return this.parseObjectLiteral();
                break;
            default:
                break;
        }
        throw syntaxError(token.type === 'eof' ? 'unexpected end of expression' : 'unexpected token', token.pos);
    }

    private parseObjectLiteral(): Node {
        this.expect('{');
        const properties: Array<{ kind: 'prop'; key: Node; computed: boolean; value: Node } | { kind: 'spread'; argument: Node }> = [];
        while (!this.is('}')) {
            if (this.eat('...')) {
                properties.push({ kind: 'spread', argument: this.parseAssignment() });
            } else {
                const { key, computed, shorthand } = this.parsePropertyKey();
                if (this.eat(':')) {
                    properties.push({ kind: 'prop', key, computed, value: this.parseAssignment() });
                } else if (this.is('(')) {
                    // A method: `name(args) { ... }`.
                    this.index--;
                    const name = this.propertyName();
                    this.expect('(');
                    const params: Pattern[] = [];
                    let rest: Pattern | undefined;
                    while (!this.is(')')) {
                        if (this.eat('...')) { rest = this.parseBindingTarget(); break; }
                        params.push(this.parseBindingElement());
                        if (!this.eat(',')) break;
                    }
                    this.expect(')');
                    properties.push({ kind: 'prop', key, computed: false, value: { type: 'Function', fn: { params, rest, body: this.parseBlock(), expression: false, name } } });
                } else if (shorthand) {
                    if (UNSUPPORTED_WORDS.has(shorthand)) throw syntaxError(`'${shorthand}' is not available in workflow expressions`, this.peek().pos);
                    // `{ a = 1 }` only means something as a pattern.
                    if (this.is('=')) {
                        this.next();
                        properties.push({ kind: 'prop', key, computed, value: { type: 'Assign', operator: '=', target: { type: 'Identifier', name: shorthand }, value: this.parseAssignment() } });
                    } else {
                        properties.push({ kind: 'prop', key, computed, value: { type: 'Identifier', name: shorthand } });
                    }
                } else {
                    throw syntaxError('expected ":"', this.peek().pos);
                }
            }
            if (!this.eat(',')) break;
        }
        this.expect('}');
        return { type: 'Object', properties };
    }

    // ----- statements -----

    parseBlock(): Node {
        this.expect('{');
        const body: Node[] = [];
        while (!this.is('}')) {
            if (this.peek().type === 'eof') throw syntaxError("expected '}'", this.peek().pos);
            body.push(this.parseStatement());
        }
        this.expect('}');
        return { type: 'Block', body };
    }

    private parseStatement(): Node {
        const token = this.peek();
        if (token.type === 'punc') {
            if (token.value === '{') return this.parseBlock();
            if (token.value === ';') { this.next(); return { type: 'Empty' }; }
        }
        if (token.type === 'name') {
            switch (token.value) {
                case 'const': case 'let': case 'var': {
                    const declaration = this.parseDeclaration();
                    this.eat(';');
                    return declaration;
                }
                case 'return': {
                    this.next();
                    const argument = this.is(';') || this.is('}') ? undefined : this.parseExpression();
                    this.eat(';');
                    return { type: 'Return', argument };
                }
                case 'if': {
                    this.next();
                    this.expect('(');
                    const test = this.parseExpression();
                    this.expect(')');
                    const consequent = this.parseStatement();
                    const alternate = this.eat('else') ? this.parseStatement() : undefined;
                    return { type: 'If', test, consequent, alternate };
                }
                case 'for': return this.parseFor();
                case 'while': {
                    this.next();
                    this.expect('(');
                    const test = this.parseExpression();
                    this.expect(')');
                    return { type: 'While', test, body: this.parseStatement(), doWhile: false };
                }
                case 'do': {
                    this.next();
                    const body = this.parseStatement();
                    this.expect('while');
                    this.expect('(');
                    const test = this.parseExpression();
                    this.expect(')');
                    this.eat(';');
                    return { type: 'While', test, body, doWhile: true };
                }
                case 'break': this.next(); this.eat(';'); return { type: 'Break' };
                case 'continue': this.next(); this.eat(';'); return { type: 'Continue' };
                case 'throw': {
                    this.next();
                    const argument = this.parseExpression();
                    this.eat(';');
                    return { type: 'Throw', argument };
                }
                case 'try': {
                    this.next();
                    const block = this.parseBlock();
                    let param: Pattern | undefined;
                    let handler: Node | undefined;
                    let finalizer: Node | undefined;
                    if (this.eat('catch')) {
                        if (this.eat('(')) {
                            param = this.parseBindingTarget();
                            this.expect(')');
                        }
                        handler = this.parseBlock();
                    }
                    if (this.eat('finally')) finalizer = this.parseBlock();
                    if (!handler && !finalizer) throw syntaxError('try needs catch or finally', token.pos);
                    return { type: 'Try', block, param, handler, finalizer };
                }
                case 'function': {
                    // A declaration: `function name() {}` binds `name`.
                    const fn = this.parseFunction();
                    const name = fn.type === 'Function' ? fn.fn.name : undefined;
                    if (!name) throw syntaxError('a function declaration needs a name', token.pos);
                    return { type: 'Declare', kind: 'var', declarations: [{ id: { type: 'Identifier', name }, init: fn }] };
                }
                default: break;
            }
        }
        const expression = this.parseExpression();
        this.eat(';');
        return { type: 'Expression', expression };
    }

    private parseDeclaration(): Node {
        const kind = (this.next() as { value: string }).value;
        const declarations: Array<{ id: Pattern; init?: Node }> = [];
        do {
            const id = this.parseBindingTarget();
            const init = this.eat('=') ? this.parseAssignment() : undefined;
            declarations.push({ id, init });
        } while (this.eat(','));
        return { type: 'Declare', kind, declarations };
    }

    private parseFor(): Node {
        this.expect('for');
        this.expect('(');
        if ((this.is('const') || this.is('let') || this.is('var')) && (this.is('of', 2) || this.is('in', 2) || this.isPatternThen())) {
            const kind = (this.next() as { value: string }).value;
            const left = this.parseBindingTarget();
            const of = this.eat('of');
            if (!of) this.expect('in');
            const right = this.parseExpression();
            this.expect(')');
            return { type: 'ForOf', kind, left, right, body: this.parseStatement(), of };
        }
        let init: Node | undefined;
        if (!this.is(';')) {
            init = this.is('const') || this.is('let') || this.is('var') ? this.parseDeclaration() : { type: 'Expression', expression: this.parseExpression() };
        }
        if (init?.type === 'Expression' && (this.is('of') || this.is('in'))) {
            const of = this.eat('of');
            if (!of) this.expect('in');
            const right = this.parseExpression();
            this.expect(')');
            return { type: 'ForOf', kind: null, left: init.expression, right, body: this.parseStatement(), of };
        }
        this.expect(';');
        const test = this.is(';') ? undefined : this.parseExpression();
        this.expect(';');
        const update = this.is(')') ? undefined : this.parseExpression();
        this.expect(')');
        return { type: 'For', init, test, update, body: this.parseStatement() };
    }

    /** `for (const [a, b] of …)` / `for (const {a} of …)`: a pattern, then `of` or `in`. */
    private isPatternThen(): boolean {
        const open = this.peek(1);
        if (open.type !== 'punc' || (open.value !== '[' && open.value !== '{')) return false;
        let depth = 0;
        for (let i = this.index + 1; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            if (token.type === 'punc' && (token.value === '[' || token.value === '{')) depth++;
            if (token.type === 'punc' && (token.value === ']' || token.value === '}')) {
                depth--;
                if (depth === 0) {
                    const after = this.tokens[i + 1];
                    return after?.type === 'name' && (after.value === 'of' || after.value === 'in');
                }
            }
        }
        return false;
    }
}

/** Parse an expression, or throw a SafeExpressionError naming what is wrong. */
export function parseSafeExpression(source: string): void {
    new Parser(tokenize(source)).parseProgram();
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

class Scope {
    private readonly vars = new Map<string, { value: unknown; constant: boolean }>();
    constructor(readonly parent: Scope | null, readonly functionScope: boolean) {}

    lookup(name: string): { value: unknown; constant: boolean } | undefined {
        return this.vars.get(name) ?? this.parent?.lookup(name);
    }

    declare(name: string, value: unknown, kind: string): void {
        // `var` belongs to the enclosing function's scope.
        if (kind === 'var' && !this.functionScope && this.parent) {
            this.parent.declare(name, value, kind);
            return;
        }
        this.vars.set(name, { value, constant: kind === 'const' });
    }
}

const BREAK = Symbol('break');
const CONTINUE = Symbol('continue');
class ReturnSignal { constructor(readonly value: unknown) {} }

type Callable = (...args: unknown[]) => unknown;

class Interpreter {
    private steps = 0;
    private depth = 0;
    private readonly closures = new WeakSet<object>();
    private readonly deadline: number;
    private readonly maxSteps: number;

    constructor(options: SafeEvaluateOptions) {
        this.deadline = Date.now() + (options.timeoutMs ?? 5000);
        this.maxSteps = options.maxSteps ?? 5_000_000;
    }

    private tick(): void {
        this.steps++;
        if (this.steps > this.maxSteps) throw new SafeExpressionError('Expression evaluation took too many steps');
        if ((this.steps & 1023) === 0 && Date.now() > this.deadline) throw new SafeExpressionError('Expression evaluation timed out');
    }

    private static checkSize(value: unknown): unknown {
        if (typeof value === 'string' && value.length > MAX_STRING) throw new SafeExpressionError('the expression built a string over the size limit');
        if (Array.isArray(value) && value.length > MAX_ARRAY) throw new SafeExpressionError('the expression built an array over the size limit');
        return value;
    }

    private static propertyKey(key: unknown): string | symbol {
        if (typeof key === 'symbol') throw new SafeExpressionError('symbol keys are not available in workflow expressions');
        const name = String(key);
        if (BLOCKED_PROPERTIES.has(name)) throw new SafeExpressionError(`'${name}' cannot be read in workflow expressions`);
        return name;
    }

    private readMember(object: unknown, key: unknown): unknown {
        if (object === null || object === undefined) throw new TypeError(`Cannot read properties of ${object} (reading '${String(key)}')`);
        const name = Interpreter.propertyKey(key);
        // A function's own properties lead nowhere useful and some lead out.
        if (typeof object === 'function' && !(object === safeArray || object === safeObject || PROTECTED.has(object))) {
            throw new SafeExpressionError('properties of functions cannot be read in workflow expressions');
        }
        return Reflect.get(Object(object), name, object);
    }

    private writeMember(object: unknown, key: unknown, value: unknown): void {
        if (object === null || object === undefined) throw new TypeError(`Cannot set properties of ${object}`);
        if (typeof object !== 'object' && typeof object !== 'function') return;
        assertWritable(object);
        const name = Interpreter.propertyKey(key);
        if (Array.isArray(object) && name === 'length') capLength(value, 'an array');
        Reflect.set(object as object, name, value);
    }

    private callable(fn: unknown): boolean {
        return typeof fn === 'function' && (this.closures.has(fn) || ALLOWED_NATIVES.has(fn));
    }

    /**
     * A native given a function calls it: only one the expression could call
     * itself may be handed over (`[x].map(Object.getPrototypeOf)` would
     * otherwise reach a prototype).
     */
    private checkArguments(args: unknown[]): void {
        for (const arg of args) {
            if (typeof arg === 'function' && !this.callable(arg)) {
                throw new SafeExpressionError(`${arg.name || 'this function'} cannot be passed on in a workflow expression`);
            }
        }
    }

    private call(callee: unknown, receiver: unknown, args: unknown[]): unknown {
        if (typeof callee !== 'function') throw new TypeError(`${String(callee)} is not a function`);
        if (!this.callable(callee)) {
            throw new SafeExpressionError(`${callee.name || 'this function'} cannot be called from a workflow expression`);
        }
        if (!this.closures.has(callee)) this.checkArguments(args);
        PRECHECKS.get(callee)?.(receiver, args);
        if (callee === Array.prototype.fill || callee === Array.prototype.push || callee === Array.prototype.unshift ||
            callee === Array.prototype.splice || callee === Array.prototype.copyWithin || callee === Array.prototype.sort ||
            callee === Array.prototype.reverse || callee === Map.prototype.set || callee === Map.prototype.delete ||
            callee === Map.prototype.clear || callee === Set.prototype.add || callee === Set.prototype.delete ||
            callee === Set.prototype.clear) {
            assertWritable(receiver);
        }
        return Interpreter.checkSize(Reflect.apply(callee as Callable, receiver, args));
    }

    private construct(callee: unknown, args: unknown[]): unknown {
        if (!CONSTRUCTIBLE.has(callee)) throw new SafeExpressionError('only Date, Map, Set, Array and the Error types can be constructed in workflow expressions');
        this.checkArguments(args);
        return Interpreter.checkSize(Reflect.construct(callee as new (...a: unknown[]) => unknown, args));
    }

    private makeFunction(fn: Fn, scope: Scope): Callable {
        const closure = (...args: unknown[]): unknown => {
            this.depth++;
            if (this.depth > MAX_CALL_DEPTH) {
                this.depth--;
                throw new SafeExpressionError('workflow expression functions nested too deeply');
            }
            try {
                const local = new Scope(scope, true);
                if (fn.name) local.declare(fn.name, closure, 'var');
                fn.params.forEach((param, i) => this.bind(param, args[i], local, 'let'));
                if (fn.rest) this.bind(fn.rest, args.slice(fn.params.length), local, 'let');
                if (fn.expression) return this.evaluate(fn.body, local);
                const outcome = this.execute(fn.body, local);
                return outcome instanceof ReturnSignal ? outcome.value : undefined;
            } finally {
                this.depth--;
            }
        };
        this.closures.add(closure);
        return closure;
    }

    private bind(pattern: Pattern, value: unknown, scope: Scope, kind: string | null): void {
        this.tick();
        switch (pattern.type) {
            case 'Identifier':
                if (kind) scope.declare(pattern.name, value, kind);
                else this.assignName(pattern.name, value, scope);
                return;
            case 'AssignmentPattern':
                this.bind(pattern.left, value === undefined ? this.evaluate(pattern.right, scope) : value, scope, kind);
                return;
            case 'ArrayPattern': {
                if (value === null || value === undefined) throw new TypeError(`${value} is not iterable`);
                const items = this.iterate(value);
                pattern.elements.forEach((element, i) => { if (element) this.bind(element, items[i], scope, kind); });
                if (pattern.rest) this.bind(pattern.rest, items.slice(pattern.elements.length), scope, kind);
                return;
            }
            case 'ObjectPattern': {
                if (value === null || value === undefined) throw new TypeError(`Cannot destructure ${value}`);
                const used = new Set<string | symbol>();
                for (const property of pattern.properties) {
                    const key = Interpreter.propertyKey(property.computed ? this.evaluate(property.key, scope) : (property.key as { value: unknown }).value);
                    used.add(key);
                    this.bind(property.value, this.readMember(value, key), scope, kind);
                }
                if (pattern.rest) {
                    const rest: Record<string, unknown> = {};
                    for (const [key, item] of Object.entries(value as object)) if (!used.has(key)) rest[key] = item;
                    this.bind(pattern.rest, rest, scope, kind);
                }
                return;
            }
        }
    }

    private assignName(name: string, value: unknown, scope: Scope): void {
        const found = scope.lookup(name);
        if (!found) throw new ReferenceError(`${name} is not defined`);
        if (found.constant) throw new TypeError(`Assignment to constant variable '${name}'.`);
        found.value = value;
    }

    private iterate(value: unknown): unknown[] {
        if (typeof value === 'string' || Array.isArray(value) || value instanceof Map || value instanceof Set) {
            return Array.from(value as Iterable<unknown>);
        }
        const next = (value as { next?: unknown } | null)?.next;
        if (value && typeof value === 'object' && typeof next === 'function' && ALLOWED_NATIVES.has(next)) {
            return Array.from(value as Iterable<unknown>);
        }
        throw new TypeError('only strings, arrays, maps and sets can be iterated in workflow expressions');
    }

    private spreadList(items: Array<Node | { type: 'Spread'; argument: Node }>, scope: Scope): unknown[] {
        const out: unknown[] = [];
        for (const item of items) {
            if (item.type === 'Spread') out.push(...this.iterate(this.evaluate(item.argument, scope)));
            else out.push(this.evaluate(item, scope));
        }
        return Interpreter.checkSize(out) as unknown[];
    }

    evaluate(node: Node, scope: Scope): unknown {
        this.tick();
        switch (node.type) {
            case 'Literal': return node.value;
            case 'Template': {
                let text = node.quasis[0];
                node.expressions.forEach((expression, i) => {
                    text += String(this.evaluate(expression, scope)) + node.quasis[i + 1];
                    Interpreter.checkSize(text);
                });
                return text;
            }
            case 'Identifier': {
                const found = scope.lookup(node.name);
                if (found) return found.value;
                if (Object.hasOwn(GLOBALS, node.name)) return GLOBALS[node.name];
                throw new ReferenceError(`${node.name} is not defined`);
            }
            case 'Array': return this.spreadList(node.elements, scope);
            case 'Object': {
                const out: Record<string, unknown> = {};
                for (const property of node.properties) {
                    if (property.kind === 'spread') {
                        const source = this.evaluate(property.argument, scope);
                        if (source && typeof source === 'object') Object.assign(out, source);
                        continue;
                    }
                    const key = Interpreter.propertyKey(property.computed ? this.evaluate(property.key, scope) : (property.key as { value: unknown }).value);
                    out[key as string] = this.evaluate(property.value, scope);
                }
                return out;
            }
            case 'Member': {
                const object = this.evaluate(node.object, scope);
                if (node.optional && (object === null || object === undefined)) return undefined;
                const key = node.computed ? this.evaluate(node.property, scope) : (node.property as { value: unknown }).value;
                return this.readMember(object, key);
            }
            case 'Call': {
                let receiver: unknown;
                let callee: unknown;
                if (node.callee.type === 'Member') {
                    receiver = this.evaluate(node.callee.object, scope);
                    if (node.callee.optional && (receiver === null || receiver === undefined)) return undefined;
                    const key = node.callee.computed ? this.evaluate(node.callee.property, scope) : (node.callee.property as { value: unknown }).value;
                    callee = this.readMember(receiver, key);
                } else {
                    callee = this.evaluate(node.callee, scope);
                }
                if (node.optional && (callee === null || callee === undefined)) return undefined;
                return this.call(callee, receiver, this.spreadList(node.args, scope));
            }
            case 'New': return this.construct(this.evaluate(node.callee, scope), this.spreadList(node.args, scope));
            case 'Unary': {
                if (node.operator === 'typeof' && node.argument.type === 'Identifier' && !scope.lookup(node.argument.name) && !Object.hasOwn(GLOBALS, node.argument.name)) {
                    return 'undefined';
                }
                const value = this.evaluate(node.argument, scope) as any;
                switch (node.operator) {
                    case '!': return !value;
                    case '-': return -value;
                    case '+': return +value;
                    case '~': return ~value;
                    case 'typeof': return typeof value;
                    case 'void': return undefined;
                }
                break;
            }
            case 'Update': {
                const old = Number(this.evaluate(node.argument, scope));
                const updated = node.operator === '++' ? old + 1 : old - 1;
                this.assignTo(node.argument, updated, scope);
                return node.prefix ? updated : old;
            }
            case 'Binary': return this.binary(node.operator, this.evaluate(node.left, scope), this.evaluate(node.right, scope));
            case 'Logical': {
                const left = this.evaluate(node.left, scope);
                if (node.operator === '&&') return left ? this.evaluate(node.right, scope) : left;
                if (node.operator === '||') return left ? left : this.evaluate(node.right, scope);
                return left ?? this.evaluate(node.right, scope);
            }
            case 'Conditional': return this.evaluate(node.test, scope) ? this.evaluate(node.consequent, scope) : this.evaluate(node.alternate, scope);
            case 'Assign': {
                if (node.target.type === 'ArrayPattern' || node.target.type === 'ObjectPattern') {
                    const value = this.evaluate(node.value, scope);
                    this.bind(node.target, value, scope, null);
                    return value;
                }
                const target = node.target as Node;
                if (node.operator === '=') {
                    const value = this.evaluate(node.value, scope);
                    this.assignTo(target, value, scope);
                    return value;
                }
                const current = this.evaluate(target, scope);
                if (node.operator === '&&=' || node.operator === '||=' || node.operator === '??=') {
                    const keep = node.operator === '&&=' ? !current : node.operator === '||=' ? !!current : current !== null && current !== undefined;
                    if (keep) return current;
                    const value = this.evaluate(node.value, scope);
                    this.assignTo(target, value, scope);
                    return value;
                }
                const value = this.binary(node.operator.slice(0, -1), current, this.evaluate(node.value, scope));
                this.assignTo(target, value, scope);
                return value;
            }
            case 'Sequence': {
                let last: unknown;
                for (const expression of node.expressions) last = this.evaluate(expression, scope);
                return last;
            }
            case 'Function': return this.makeFunction(node.fn, scope);
            default: break;
        }
        throw new SafeExpressionError(`unexpected ${node.type} in an expression`);
    }

    private assignTo(target: Node, value: unknown, scope: Scope): void {
        if (target.type === 'Identifier') { this.assignName(target.name, value, scope); return; }
        if (target.type === 'Member') {
            const object = this.evaluate(target.object, scope);
            const key = target.computed ? this.evaluate(target.property, scope) : (target.property as { value: unknown }).value;
            this.writeMember(object, key, value);
            return;
        }
        throw new SafeExpressionError('invalid assignment target');
    }

    private binary(operator: string, left: unknown, right: unknown): unknown {
        const l = left as any;
        const r = right as any;
        switch (operator) {
            case '+': return Interpreter.checkSize(l + r);
            case '-': return l - r;
            case '*': return l * r;
            case '/': return l / r;
            case '%': return l % r;
            case '**': return l ** r;
            case '==': return l == r;
            case '!=': return l != r;
            case '===': return l === r;
            case '!==': return l !== r;
            case '<': return l < r;
            case '>': return l > r;
            case '<=': return l <= r;
            case '>=': return l >= r;
            case '<<': return l << r;
            case '>>': return l >> r;
            case '>>>': return l >>> r;
            case '&': return l & r;
            case '|': return l | r;
            case '^': return l ^ r;
            case 'in':
                if (right === null || typeof right !== 'object') throw new TypeError("Cannot use 'in' to search a value that is not an object");
                return Interpreter.propertyKey(left) in (right as object);
            case 'instanceof':
                if (typeof right !== 'function') throw new TypeError("Right-hand side of 'instanceof' is not callable");
                return left instanceof (right as Callable);
        }
        throw new SafeExpressionError(`unsupported operator ${operator}`);
    }

    /** Run a statement; a ReturnSignal, BREAK or CONTINUE comes back when control leaves it. */
    execute(node: Node, scope: Scope): unknown {
        this.tick();
        switch (node.type) {
            case 'Block': {
                const local = new Scope(scope, false);
                for (const statement of node.body) {
                    const outcome = this.execute(statement, local);
                    if (outcome !== undefined) return outcome;
                }
                return undefined;
            }
            case 'Declare':
                for (const declaration of node.declarations) {
                    this.bind(declaration.id, declaration.init ? this.evaluate(declaration.init, scope) : undefined, scope, node.kind);
                }
                return undefined;
            case 'Expression': this.evaluate(node.expression, scope); return undefined;
            case 'Return': return new ReturnSignal(node.argument ? this.evaluate(node.argument, scope) : undefined);
            case 'If':
                if (this.evaluate(node.test, scope)) return this.execute(node.consequent, scope);
                return node.alternate ? this.execute(node.alternate, scope) : undefined;
            case 'For': {
                const local = new Scope(scope, false);
                if (node.init) this.execute(node.init, local);
                for (; node.test ? this.evaluate(node.test, local) : true; node.update && this.evaluate(node.update, local)) {
                    const outcome = this.execute(node.body, local);
                    if (outcome === BREAK) break;
                    if (outcome === CONTINUE) continue;
                    if (outcome !== undefined) return outcome;
                }
                return undefined;
            }
            case 'ForOf': {
                const source = this.evaluate(node.right, scope);
                const items = node.of ? this.iterate(source) : (source && typeof source === 'object' ? Object.keys(source) : []);
                for (const item of items) {
                    const local = new Scope(scope, false);
                    if (node.kind) this.bind(node.left as Pattern, item, local, node.kind);
                    else this.assignTo(node.left as Node, item, local);
                    const outcome = this.execute(node.body, local);
                    if (outcome === BREAK) break;
                    if (outcome === CONTINUE) continue;
                    if (outcome !== undefined) return outcome;
                }
                return undefined;
            }
            case 'While': {
                if (node.doWhile) {
                    do {
                        const outcome = this.execute(node.body, scope);
                        if (outcome === BREAK) break;
                        if (outcome !== undefined && outcome !== CONTINUE) return outcome;
                    } while (this.evaluate(node.test, scope));
                    return undefined;
                }
                while (this.evaluate(node.test, scope)) {
                    const outcome = this.execute(node.body, scope);
                    if (outcome === BREAK) break;
                    if (outcome === CONTINUE) continue;
                    if (outcome !== undefined) return outcome;
                }
                return undefined;
            }
            case 'Break': return BREAK;
            case 'Continue': return CONTINUE;
            case 'Throw': throw this.evaluate(node.argument, scope);
            case 'Try': {
                try {
                    return this.execute(node.block, scope);
                } catch (error) {
                    // The deadline and the sandbox's refusals cannot be caught by the expression.
                    if (error instanceof SafeExpressionError || !node.handler) throw error;
                    const local = new Scope(scope, false);
                    if (node.param) this.bind(node.param, error, local, 'let');
                    return this.execute(node.handler, local);
                } finally {
                    if (node.finalizer) {
                        const outcome = this.execute(node.finalizer, scope);
                        if (outcome !== undefined) return outcome;
                    }
                }
            }
            case 'Empty': return undefined;
            default:
                this.evaluate(node, scope);
                return undefined;
        }
    }
}

/**
 * Evaluate `source` (one expression) with `bindings` as its variables.
 * Throws what the expression throws, or a SafeExpressionError for a syntax
 * error, a refused operation or the deadline.
 */
export function evaluateSafeExpression(source: string, bindings: Record<string, unknown>, options: SafeEvaluateOptions = {}): unknown {
    const tree = new Parser(tokenize(source)).parseProgram();
    const scope = new Scope(null, true);
    for (const [name, value] of Object.entries(bindings)) scope.declare(name, value, 'const');
    return new Interpreter(options).evaluate(tree, scope);
}
