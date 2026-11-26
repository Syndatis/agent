/**
 * `file:structured` — built-in tree-sitter–backed structural file tools.
 *
 * Mirrors the workflow-memory module's shape: an ability-gated factory
 * that returns LLM-facing tools, registered alongside other built-in
 * abilities in `StateMachineAgent.registerStateTools`. The tools let
 * the LLM navigate a codebase by structure (symbols, definitions,
 * references) rather than raw text, so prompts like "find the
 * authentication middleware" can be answered with a precise file +
 * line + body instead of a bag of grep hits.
 *
 * Tools:
 *
 *   - `show_structure(file)`        — hierarchical outline of a file.
 *   - `list_symbols(file)`          — flat symbol list with locations.
 *   - `find_symbol(name, path, recursive)` — locate a symbol by name.
 *   - `referencing_symbols(symbol, path, recursive)` — usage sites.
 *   - `symbol_contents(symbol, file)` — source text of a named symbol.
 *   - `replace_symbol(symbol, file, new_content)` — replace a whole
 *     declaration in place (the structural edit).
 *
 * Language support is detected by file extension. Languages without a
 * registered grammar return a "language not supported" error rather
 * than silently failing on a fragile heuristic — the LLM should know
 * when to fall back to plain text reads.
 *
 * The parser instances are lazy / cached per language so the first
 * call pays the load cost; subsequent calls reuse the same Parser
 * object. Tree-sitter parsers are not thread-safe but the agent
 * runtime is single-threaded by design (Vitest sets singleThread:
 * true; the production loop is sequential).
 */

import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import { Tool } from '../classes/LLMExecutor.js';
import { resolveProjectPath } from '../lib/report-files.js';
import { flag } from '../plugins/builtin/tool-args.js';

// Tree-sitter and its language grammars are CommonJS modules with
// native bindings. The core package is ESM (`"type": "module"`), so
// we can't `require` directly — synthesise a CJS require via
// createRequire so the grammars load through node's normal CJS
// resolution. Done once at module load to avoid re-creating the
// require function on every grammar pull.
const cjsRequire = createRequire(import.meta.url);

// Tree-sitter is a CommonJS module with native bindings; require() it
// inside the load helper so a missing/unbuilt grammar doesn't crash
// the whole module on import. The actual binding is only constructed
// the first time a tool needing that language fires.
//
// The `any` type is deliberate: `tree-sitter`'s TS declarations don't
// model `descendantsOfType` / `childForFieldName` precisely enough
// for typed walking, and the cost of writing precise types here
// (which would just shadow the grammar's own node-type enum) far
// exceeds the benefit.
 

/**
 * LEGACY ability identifier for the structural tools. Kept for existing
 * workflow JSONs: grants the read-only set, and additionally unlocks
 * `replace_symbol` when the state also holds `file:edit`/`file:write`
 * (the pre-split behaviour). New workflows should use the explicit
 * read/write abilities below instead.
 */
export const FILE_STRUCTURED_ABILITY = 'file:structured';
/**
 * Read-only structural tools: show_structure, list_symbols, find_symbol,
 * referencing_symbols, symbol_contents.
 */
export const FILE_STRUCTURED_READ_ABILITY = 'file:structured_read';
/**
 * Structural EDITING: replace_symbol (rewrites a whole declaration in
 * place). Grant alongside `file:structured_read` — write without the
 * navigation tools is rarely useful.
 */
export const FILE_STRUCTURED_WRITE_ABILITY = 'file:structured_write';

/**
 * Symbol kinds the tools surface. Deliberately small and language-
 * neutral — the LLM doesn't need to disambiguate `class_declaration`
 * vs `interface_declaration` vs `type_alias_declaration` for most
 * navigation tasks, and a tight kind enum keeps outputs scannable.
 */
export type SymbolKind =
  | 'class'
  | 'interface'
  | 'function'
  | 'method'
  | 'type'
  | 'enum'
  | 'variable'
  | 'module';

/**
 * Per-language extractor. Each entry knows which AST node types
 * represent declarations, what kind they map to, and how to pull a
 * name out (either via tree-sitter's `name` field or a custom
 * resolver). Reference scanning uses the `referenceNodeType` list
 * (typically just `identifier`).
 */
interface LanguageDef {
  /** Tree-sitter language object — passed to `parser.setLanguage`. */
  language: any;
  /** Common file extensions (lowercase, with leading dot). */
  extensions: string[];
  /** AST node types that declare a named symbol, plus how to read the name. */
  declarations: Array<{
    nodeType: string;
    kind: SymbolKind;
    /** Field on the node containing the identifier (defaults to `'name'`). */
    nameField?: string;
    /** Optional custom resolver for languages where the name isn't a single field. */
    resolveName?: (node: any) => string | null;
    /**
     * When true, skip this declaration if any ancestor is a function /
     * method body. Used to drop noisy local `const`/`let`
     * variable_declarators from the outline while still surfacing
     * top-level ones. Without this filter, every loop variable, every
     * temp inside a function shows up as a "top-level variable".
     */
    skipInsideFunction?: boolean;
  }>;
  /** AST node types whose `.text` is treated as a symbol use for reference lookups. */
  referenceNodeType: string;
}

/**
 * Node types that introduce a function-body scope across the
 * supported languages. Used by `skipInsideFunction` to keep local
 * variables out of the structural outline.
 */
const FUNCTION_BODY_NODE_TYPES = new Set<string>([
  'function_declaration',
  'function_expression',
  'function_definition',
  'arrow_function',
  'method_definition',
  'method_declaration',
  'constructor_declaration',
  'lambda',
  'lambda_expression',
]);

function isInsideFunction(node: any): boolean {
  let n = node.parent;
  while (n) {
    if (FUNCTION_BODY_NODE_TYPES.has(n.type)) return true;
    n = n.parent;
  }
  return false;
}

/**
 * Lazy language loader. Each entry is a function returning the loaded
 * `LanguageDef`; the result is memoised on first call. Storing
 * loaders (not loaded defs) means a corrupted grammar binding for
 * one language doesn't take the whole module down — only the load
 * call for that specific extension fails.
 */
type LanguageLoader = () => LanguageDef;

const LANGUAGE_LOADERS: Record<string, LanguageLoader> = {};
const LANGUAGE_CACHE: Map<string, LanguageDef> = new Map();

function registerLanguage(name: string, loader: LanguageLoader): void {
  LANGUAGE_LOADERS[name] = loader;
}

function loadLanguage(name: string): LanguageDef | null {
  const cached = LANGUAGE_CACHE.get(name);
  if (cached) return cached;
  const loader = LANGUAGE_LOADERS[name];
  if (!loader) return null;
  try {
    const def = loader();
    LANGUAGE_CACHE.set(name, def);
    return def;
  } catch {
    return null;
  }
}

/**
 * Resolve a file extension to a registered language. Multiple
 * extensions can share a language (e.g. `.ts` + `.tsx` both map to
 * `typescript`). The match is case-insensitive.
 */
function languageForFile(filePath: string): LanguageDef | null {
  const ext = path.extname(filePath).toLowerCase();
  for (const [name] of Object.entries(LANGUAGE_LOADERS)) {
    const def = loadLanguage(name);
    if (def && def.extensions.includes(ext)) return def;
  }
  return null;
}

/**
 * Language families: when the user asks for `cpp`, they almost always
 * also want `.c` / `.h` files (since C++ is a superset of C and most
 * C++ codebases mix the two). We add the family member's extensions
 * to the walker filter AND force the cpp grammar to parse them, so a
 * `.h` containing C++ classes doesn't fall through to the C parser
 * and break on `class` / templates.
 *
 * Currently only `cpp ← c` is modelled. If we later add Kotlin /
 * Scala / Swift grammars, similar families will go here.
 */
const LANGUAGE_FAMILY: Record<string, string[]> = {
  cpp: ['c'],
};

/**
 * Look up a language definition by its registered name (the same key
 * used in {@link registerLanguage}). Case-insensitive on the lookup
 * but the canonical names are lowercase ASCII. Returns null when the
 * grammar isn't registered or fails to load.
 */
function resolveLanguage(name: string): LanguageDef | null {
  return loadLanguage(name.toLowerCase());
}

/**
 * Collect every extension the user is likely to want when they
 * request a given language. For most languages this is just that
 * language's own extensions; for `cpp` it also pulls in the C
 * family. Used as the file-walker's allowlist when `find_symbol` /
 * `referencing_symbols` is called with an explicit `language` arg.
 */
function extensionsForLanguageFamily(name: string): Set<string> {
  const out = new Set<string>();
  const seed = resolveLanguage(name);
  if (seed) seed.extensions.forEach((e) => out.add(e));
  const family = LANGUAGE_FAMILY[name.toLowerCase()] ?? [];
  for (const member of family) {
    const def = resolveLanguage(member);
    if (def) def.extensions.forEach((e) => out.add(e));
  }
  return out;
}

// --- Language registrations -----------------------------------------

registerLanguage('typescript', () => {
  const TS = cjsRequire('tree-sitter-typescript');
  return {
    language: TS.typescript,
    extensions: ['.ts'],
    referenceNodeType: 'identifier',
    declarations: [
      { nodeType: 'function_declaration', kind: 'function' },
      { nodeType: 'class_declaration', kind: 'class' },
      { nodeType: 'interface_declaration', kind: 'interface' },
      { nodeType: 'type_alias_declaration', kind: 'type' },
      { nodeType: 'enum_declaration', kind: 'enum' },
      { nodeType: 'method_definition', kind: 'method' },
      {
        nodeType: 'public_field_definition',
        kind: 'variable',
        nameField: 'name',
      },
      // `const x = …` / `let x = …` at module scope. Caught via the
      // child variable_declarator's `name` (identifier) field. Skipped
      // when nested inside a function body so local temps don't
      // pollute the outline.
      {
        nodeType: 'variable_declarator',
        kind: 'variable',
        nameField: 'name',
        skipInsideFunction: true,
      },
    ],
  };
});

registerLanguage('tsx', () => {
  const TS = cjsRequire('tree-sitter-typescript');
  return {
    language: TS.tsx,
    extensions: ['.tsx'],
    referenceNodeType: 'identifier',
    declarations: [
      { nodeType: 'function_declaration', kind: 'function' },
      { nodeType: 'class_declaration', kind: 'class' },
      { nodeType: 'interface_declaration', kind: 'interface' },
      { nodeType: 'type_alias_declaration', kind: 'type' },
      { nodeType: 'enum_declaration', kind: 'enum' },
      { nodeType: 'method_definition', kind: 'method' },
      { nodeType: 'public_field_definition', kind: 'variable', nameField: 'name' },
      {
        nodeType: 'variable_declarator',
        kind: 'variable',
        nameField: 'name',
        skipInsideFunction: true,
      },
    ],
  };
});

registerLanguage('javascript', () => {
  const JS = cjsRequire('tree-sitter-javascript');
  return {
    language: JS,
    extensions: ['.js', '.mjs', '.cjs', '.jsx'],
    referenceNodeType: 'identifier',
    declarations: [
      { nodeType: 'function_declaration', kind: 'function' },
      { nodeType: 'class_declaration', kind: 'class' },
      { nodeType: 'method_definition', kind: 'method' },
      {
        nodeType: 'variable_declarator',
        kind: 'variable',
        nameField: 'name',
        skipInsideFunction: true,
      },
    ],
  };
});

registerLanguage('python', () => {
  const PY = cjsRequire('tree-sitter-python');
  return {
    language: PY,
    extensions: ['.py'],
    referenceNodeType: 'identifier',
    declarations: [
      { nodeType: 'function_definition', kind: 'function' },
      { nodeType: 'class_definition', kind: 'class' },
    ],
  };
});

registerLanguage('c', () => {
  const C = cjsRequire('tree-sitter-c');
  return {
    language: C,
    extensions: ['.c', '.h'],
    referenceNodeType: 'identifier',
    declarations: [
      {
        nodeType: 'function_definition',
        kind: 'function',
        resolveName: (node: any) => extractCDeclaratorName(node.childForFieldName('declarator')),
      },
      { nodeType: 'struct_specifier', kind: 'type' },
      { nodeType: 'enum_specifier', kind: 'enum' },
      { nodeType: 'type_definition', kind: 'type' },
    ],
  };
});

registerLanguage('java', () => {
  const JAVA = cjsRequire('tree-sitter-java');
  return {
    language: JAVA,
    extensions: ['.java'],
    referenceNodeType: 'identifier',
    declarations: [
      { nodeType: 'class_declaration', kind: 'class' },
      { nodeType: 'interface_declaration', kind: 'interface' },
      { nodeType: 'enum_declaration', kind: 'enum' },
      { nodeType: 'method_declaration', kind: 'method' },
      { nodeType: 'constructor_declaration', kind: 'method' },
      // Java's `record` type (Java 14+) — represented as record_declaration.
      { nodeType: 'record_declaration', kind: 'type' },
      // Top-level/class fields land as variable_declarators inside
      // field_declaration. The name field is the identifier. Skip
      // nested ones to filter out method-local variables.
      {
        nodeType: 'variable_declarator',
        kind: 'variable',
        nameField: 'name',
        skipInsideFunction: true,
      },
      // Annotation types: `@interface Foo { ... }`.
      { nodeType: 'annotation_type_declaration', kind: 'type' },
    ],
  };
});

registerLanguage('cpp', () => {
  const CPP = cjsRequire('tree-sitter-cpp');
  return {
    language: CPP,
    // CUDA (.cu / .cuh) is C++ with a few extra keywords — tree-sitter-cpp
    // parses it well enough for symbol extraction; without the .cu mapping
    // a recursive scan of a CUDA-heavy project (llama.cpp, ggml, etc.)
    // silently skipped every device kernel.
    extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.cu', '.cuh'],
    referenceNodeType: 'identifier',
    declarations: [
      {
        nodeType: 'function_definition',
        kind: 'function',
        resolveName: (node: any) => extractCDeclaratorName(node.childForFieldName('declarator')),
      },
      { nodeType: 'class_specifier', kind: 'class' },
      { nodeType: 'struct_specifier', kind: 'type' },
      { nodeType: 'enum_specifier', kind: 'enum' },
      { nodeType: 'namespace_definition', kind: 'module' },
    ],
  };
});

/**
 * C-family declarator unwrap. Function definitions in C/C++ nest the
 * actual identifier under a chain of declarator wrappers (e.g.
 * `pointer_declarator → function_declarator → identifier`). Walk
 * down looking for the first identifier-like leaf.
 */
function extractCDeclaratorName(node: any): string | null {
  if (!node) return null;
  // Direct hits: identifier-bearing terminals.
  if (
    node.type === 'identifier' ||
    node.type === 'field_identifier' ||
    node.type === 'type_identifier'
  ) {
    return node.text;
  }
  // Function declarator: name lives in the `declarator` field.
  if (node.type === 'function_declarator') {
    return extractCDeclaratorName(node.childForFieldName('declarator'));
  }
  // Pointer / reference declarators wrap the inner one.
  const inner = node.childForFieldName('declarator');
  if (inner) return extractCDeclaratorName(inner);
  // Fallback: scan children for the first identifier-ish node.
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    const result = extractCDeclaratorName(child);
    if (result) return result;
  }
  return null;
}

// --- Core extraction ------------------------------------------------

/**
 * One symbol record. Line numbers are 1-based; column is 0-based
 * (matches how editors report positions and what tree-sitter
 * natively emits).
 */
export interface SymbolRecord {
  name: string;
  kind: SymbolKind;
  /** 1-based start line in the source file. */
  startLine: number;
  /** 1-based end line in the source file. */
  endLine: number;
  /** 0-based start column. */
  startColumn: number;
  /** Fully-qualified container path (e.g. `Foo.bar` for a method). */
  container?: string;
}

interface ParsedFile {
  language: LanguageDef;
  source: string;
  tree: any;
  symbols: SymbolRecord[];
}

let cachedParser: any = null;

function getParser(): any {
  if (cachedParser) return cachedParser;
  const Parser = cjsRequire('tree-sitter');
  cachedParser = new Parser();
  return cachedParser;
}

/**
 * Hard size limit for a single source file. Tree-sitter scales well
 * but parsing a 10 MB autogenerated header (think llama.cpp's vocab
 * tables or generated grammar code) on every directory walk turns a
 * "where is this symbol?" call into a 30-second stall. Files over
 * this ceiling are skipped with an error result; the LLM can read
 * them via the standard file-read tool if it really needs to.
 */
const MAX_PARSE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB

async function parseFile(
  filePath: string,
  forceLanguage?: LanguageDef,
  /**
   * Skip the parse unless the source contains this text. A declaration of,
   * or reference to, an identifier cannot exist in a file whose text lacks
   * it, so directory scans pass the name here: parsing is the expensive
   * part, and most files of a large tree never mention the name — a
   * whole-llama.cpp reference scan spent a minute or two parsing files
   * that could not match.
   */
  mustContain?: string,
): Promise<ParsedFile | { error: string }> {
  // When the caller passes `forceLanguage` (find_symbol / referencing_symbols
  // called with an explicit `language` arg), use that grammar regardless
  // of the extension. This is how a `.h` file in a cpp scan ends up
  // parsed with the cpp grammar instead of the C one — C++ headers
  // would otherwise blow up on `class`/templates.
  const language = forceLanguage ?? languageForFile(filePath);
  if (!language) {
    return {
      error: `Unsupported file extension '${path.extname(filePath) || '(none)'}'. Supported: ${supportedExtensions().join(', ')}.`,
    };
  }
  // Stat before reading so we can bail on giants cheaply.
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_PARSE_SIZE_BYTES) {
      return {
        error: `File '${filePath}' is ${stat.size} bytes — over the ${MAX_PARSE_SIZE_BYTES}-byte parse ceiling. Skipped.`,
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `Cannot stat '${filePath}': ${msg}` };
  }
  let source: string;
  try {
    source = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `Cannot read '${filePath}': ${msg}` };
  }
  if (mustContain !== undefined && !source.includes(mustContain)) {
    return { error: `'${filePath}' does not mention '${mustContain}'. Skipped.` };
  }
  const parser = getParser();
  parser.setLanguage(language.language);
  const tree = parser.parse(source);
  const symbols = extractSymbols(tree.rootNode, language);
  return { language, source, tree, symbols };
}

function supportedExtensions(): string[] {
  const exts = new Set<string>();
  for (const name of Object.keys(LANGUAGE_LOADERS)) {
    const def = loadLanguage(name);
    if (def) def.extensions.forEach((e) => exts.add(e));
  }
  return Array.from(exts).sort();
}

/**
 * Walk the AST collecting symbols whose node type is registered in
 * the language def. The container path is built from enclosing
 * class/namespace/module declarations so `Foo.bar` is distinguishable
 * from a top-level `bar`. Anonymous declarations (e.g. arrow
 * functions assigned to nothing) are skipped — they have no name to
 * surface.
 */
function extractSymbols(root: any, language: LanguageDef): SymbolRecord[] {
  const out: SymbolRecord[] = [];
  const declMap = new Map<
    string,
    {
      kind: SymbolKind;
      nameField?: string;
      resolveName?: (n: any) => string | null;
      skipInsideFunction?: boolean;
    }
  >();
  for (const d of language.declarations) {
    declMap.set(d.nodeType, d);
  }

  const containerStack: Array<{ name: string; nodeType: string }> = [];

  const walk = (node: any): void => {
    const decl = declMap.get(node.type);
    let name: string | null = null;
    if (decl && (!decl.skipInsideFunction || !isInsideFunction(node))) {
      if (decl.resolveName) {
        name = decl.resolveName(node);
      } else {
        const field = decl.nameField ?? 'name';
        const nameNode = node.childForFieldName(field);
        if (nameNode) name = nameNode.text;
      }
      if (name) {
        const container = containerStack.length > 0
          ? containerStack.map((c) => c.name).join('.')
          : undefined;
        out.push({
          name,
          kind: decl.kind,
          startLine: node.startPosition.row + 1,
          endLine: node.endPosition.row + 1,
          startColumn: node.startPosition.column,
          container,
        });
      }
    }

    // Push container for nested symbols. We push for kinds that
    // naturally namespace their contents — classes, interfaces,
    // namespaces — and pop on the way back up.
    const pushedContainer = decl && name !== null && isContainerKind(decl.kind);
    if (pushedContainer) {
      containerStack.push({ name: name as string, nodeType: node.type });
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      walk(node.namedChild(i));
    }
    if (pushedContainer) containerStack.pop();
  };

  walk(root);
  return out;
}

function isContainerKind(kind: SymbolKind): boolean {
  return kind === 'class' || kind === 'interface' || kind === 'module';
}

// --- Tool surfaces --------------------------------------------------

/**
 * Render a hierarchical outline. Symbols are grouped under their
 * `container` (which may be empty for top-level entries) and emitted
 * with kind + line range. The format is plain text, not JSON — easy
 * for the LLM to summarise and quick for humans to skim.
 *
 * Example:
 *
 *   (top-level)
 *     class Foo  [12-45]
 *     function bar  [47-58]
 *   Foo
 *     method baz  [13-20]
 *     method qux  [22-30]
 */
function renderStructure(symbols: SymbolRecord[]): string {
  if (symbols.length === 0) return '(no named symbols found)';
  const groups = new Map<string, SymbolRecord[]>();
  for (const s of symbols) {
    const key = s.container ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  const lines: string[] = [];
  const containers = Array.from(groups.keys()).sort();
  for (const c of containers) {
    lines.push(c === '' ? '(top-level)' : c);
    for (const s of groups.get(c)!) {
      lines.push(`  ${s.kind} ${s.name}  [${s.startLine}-${s.endLine}]`);
    }
  }
  return lines.join('\n');
}

/**
 * Match a sought symbol against a record. Empty / undefined `name`
 * arguments match everything (used by callers that want every
 * declaration in a tree, not a name-filtered subset).
 */
/**
 * How long a directory scan may run before it returns what it has. Even
 * with the text prefilter a scan of a vast tree with a common name could
 * run long; a partial answer that says so beats a tool call that looks hung.
 */
const DIRECTORY_SCAN_BUDGET_MS = 45_000;

/** The fields a scan adds when it stopped at the budget. */
function scanStopped(started: number, scanned: number): Record<string, unknown> {
  return Date.now() - started < DIRECTORY_SCAN_BUDGET_MS
    ? {}
    : {
        truncated: true,
        note:
          `Stopped after ${DIRECTORY_SCAN_BUDGET_MS / 1000} s having checked ${scanned} file(s); the results are partial. ` +
          'Narrow `path` to the relevant subdirectory, or pass `language`.',
      };
}

function symbolMatches(record: SymbolRecord, name: string | undefined): boolean {
  if (!name) return true;
  return record.name === name;
}

/**
 * Recursively walk a directory yielding files that match the
 * extension allowlist. Skips `node_modules`, `.git`, `dist`, and
 * common build dirs so a "recursive: true" call on a project root
 * doesn't drown in junk. Symlinks are not followed (cycle hazard).
 */
async function* walkFiles(
  root: string,
  recursive: boolean,
  allowedExts: Set<string>,
): AsyncGenerator<string> {
  const SKIP_DIRS = new Set([
    // JS / TS ecosystem
    'node_modules', '.next', '.turbo', '.cache',
    // VCS / editor
    '.git', '.hg', '.svn', '.idea', '.vscode',
    // Generic build output
    'dist', 'build', 'out', 'bin', 'obj', 'target',
    // C / C++ — CMake produces lots of these
    'cmake-build-debug', 'cmake-build-release', 'CMakeFiles', '_build',
    // Python
    '__pycache__', '.pytest_cache', '.venv', 'venv', 'env',
    // Misc
    'vendor', 'third_party',
  ]);
  const stat = await fs.stat(root).catch(() => null);
  if (!stat) return;
  if (stat.isFile()) {
    if (allowedExts.has(path.extname(root).toLowerCase())) yield root;
    return;
  }
  if (!stat.isDirectory()) return;
  const queue: string[] = [root];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (allowedExts.has(path.extname(entry.name).toLowerCase())) yield full;
      } else if (entry.isDirectory() && recursive) {
        queue.push(full);
      }
    }
  }
}

/**
 * Scan a parsed file for identifiers whose text equals `name` (after
 * stripping the original definition occurrences so a class's own
 * declaration line isn't double-counted as a reference). Each hit
 * carries the enclosing line of source for context.
 */
function findReferences(parsed: ParsedFile, name: string): Array<{ line: number; column: number; lineText: string }> {
  const refs: Array<{ line: number; column: number; lineText: string }> = [];
  const refType = parsed.language.referenceNodeType;
  const declSet = new Set(parsed.language.declarations.map((d) => d.nodeType));
  // Lines as 0-indexed source array for context rendering.
  const lines = parsed.source.split('\n');

  const walk = (node: any): void => {
    if (node.type === refType && node.text === name) {
      // Skip if this identifier IS the name field of a declaration —
      // those are definitions, not references. Detect by checking
      // whether the parent is a declaration and the node is the
      // parent's `name` field child.
      const parent = node.parent;
      const isDeclName =
        parent &&
        declSet.has(parent.type) &&
        parent.childForFieldName('name') === node;
      if (!isDeclName) {
        const row = node.startPosition.row;
        refs.push({
          line: row + 1,
          column: node.startPosition.column,
          lineText: (lines[row] ?? '').trimEnd(),
        });
      }
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      walk(node.namedChild(i));
    }
  };
  walk(parsed.tree.rootNode);
  return refs;
}

/**
 * Guidance appended to every symbol-name parameter (and folded into the
 * tool descriptions). The matcher compares the query against the *bare*
 * identifier tree-sitter extracts — `set_header`, never
 * `Response::set_header` — using an exact, case-sensitive `===`. A query
 * carrying any source syntax therefore matches nothing, which reads to
 * the model as "the symbol doesn't exist" and sends it into a retry
 * loop. Spell out the decorations to strip so it passes the raw name.
 */
const BARE_NAME_GUIDANCE =
  ' Pass the BARE identifier only — no source syntax. Strip: namespace/class qualifiers ' +
  '(Response::set_header → set_header, std::vector → vector), parentheses and argument lists ' +
  '(set_header(...) → set_header), template/generic arguments (vector<int> → vector), pointer/reference ' +
  'markers (*, &), and any leading "::" or trailing "()". Do not pass a regex or a path — just the name. ' +
  'Matching is exact and case-sensitive against the declared identifier.';

// --- Public factory -------------------------------------------------

/**
 * Build the LLM-facing `file:structured` tools.
 *
 * Returns an empty array unless the state has the
 * `file:structured` ability. The factory takes a `cwd` so relative
 * paths in tool calls are resolved against the agent's working
 * directory (matches how the rest of the runtime treats paths).
 */
export function createFileStructuredTools(
  cwd: string | (() => string),
  abilities: string[],
): Tool[] {
  const hasLegacy = abilities.includes(FILE_STRUCTURED_ABILITY);
  const hasRead = hasLegacy || abilities.includes(FILE_STRUCTURED_READ_ABILITY);
  const hasWrite = abilities.includes(FILE_STRUCTURED_WRITE_ABILITY);
  if (!hasRead && !hasWrite) return [];

  // `cwd` may be a provider: the code-structure native plugin builds
  // these tools ONCE at plugin load, but chats scope their working
  // directory per-turn via AsyncLocalStorage — so the resolution has to
  // happen at call time, not at factory time.
  const cwdOf = (): string => (typeof cwd === 'function' ? cwd() : cwd);
  // Confined like fs_read / fs_write: a path outside the working directory,
  // or one that leaves it through a symlink, is refused.
  const resolvePath = (p: string): string => resolveProjectPath(cwdOf(), p);

  const showStructure: Tool = {
    name: 'show_structure',
    description:
      'Render a hierarchical outline of a source file by parsing it with tree-sitter. Returns indented plain text listing every named declaration (class, function, method, type, interface, enum, top-level variable) with its kind and line range. Use this to orient yourself in an unfamiliar file before reading specific symbols — much faster than scanning the whole text. Supported languages: TypeScript, TSX, JavaScript, JSX, Python, C, C++, Java.',
    parameters: [
      { name: 'file', type: 'string', description: 'Path to the source file (relative or absolute).', required: true },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const file = String(args.file ?? '').trim();
      if (!file) return JSON.stringify({ ok: false, error: 'file is required' });
      const parsed = await parseFile(resolvePath(file));
      if ('error' in parsed) return JSON.stringify({ ok: false, error: parsed.error });
      return JSON.stringify({
        ok: true,
        file,
        symbolCount: parsed.symbols.length,
        outline: renderStructure(parsed.symbols),
      });
    },
  };

  const listSymbols: Tool = {
    name: 'list_symbols',
    description:
      'Return every named declaration in a source file as a flat JSON array. Each entry has `name`, `kind`, `startLine`, `endLine`, `startColumn`, and `container` (parent class/namespace, if any). Use this when you need to filter/process the symbol list programmatically — e.g. picking every `class` to audit, or counting public methods.',
    parameters: [
      { name: 'file', type: 'string', description: 'Path to the source file (relative or absolute).', required: true },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const file = String(args.file ?? '').trim();
      if (!file) return JSON.stringify({ ok: false, error: 'file is required' });
      const parsed = await parseFile(resolvePath(file));
      if ('error' in parsed) return JSON.stringify({ ok: false, error: parsed.error });
      return JSON.stringify({ ok: true, file, symbols: parsed.symbols });
    },
  };

  /**
   * Resolve the optional `language` argument into (a) the set of file
   * extensions to walk and (b) the LanguageDef to force-parse every
   * matching file with. Returns `null` when the language name is
   * unknown — the executor then short-circuits with an error so the
   * LLM gets a clear "language X is not registered" instead of a
   * silent empty-results response.
   *
   * Behaviour:
   *   - language given       → walker uses LANGUAGE_FAMILY-expanded
   *                            ext list; parseFile is called with
   *                            `forceLanguage` to override extension
   *                            inference (so `.h` files in a cpp
   *                            scan parse as C++).
   *   - language omitted     → walker uses every supported extension
   *                            (current behaviour); parseFile picks
   *                            grammar from extension as before.
   */
  function resolveSearchScope(language?: string): {
    exts: Set<string>;
    forceLang?: LanguageDef;
    error?: string;
  } {
    if (!language) {
      return { exts: new Set(supportedExtensions()) };
    }
    const forceLang = resolveLanguage(language);
    if (!forceLang) {
      return {
        exts: new Set(),
        error: `Unknown language '${language}'. Registered: ${Object.keys(LANGUAGE_LOADERS).sort().join(', ')}.`,
      };
    }
    return { exts: extensionsForLanguageFamily(language), forceLang };
  }

  const findSymbol: Tool = {
    name: 'find_symbol',
    description:
      'Locate every declaration of a symbol by name. `path` can be a single file or a directory; `recursive` controls whether subdirectories are walked when `path` is a directory. Returns an array of `{file, name, kind, startLine, endLine, container}` records, one per match. ' +
      'Match on the bare identifier only (e.g. `set_header`, not `Response::set_header` or `set_header(...)`). ' +
      'Pass `language` to restrict the search to one language\'s file extensions — STRONGLY RECOMMENDED for directory scans on large codebases (without it, the walker opens every file matching any supported extension, which can be thousands of files). ' +
      'Registered languages: typescript, tsx, javascript, python, c, cpp, java. `cpp` also walks C extensions (.c, .h, .cu, .cuh) and parses them with the C++ grammar (which handles C as a subset).',
    parameters: [
      { name: 'name', type: 'string', description: 'Symbol name to find (exact match, case-sensitive).' + BARE_NAME_GUIDANCE, required: true },
      { name: 'path', type: 'string', description: 'File or directory path (relative or absolute) to search in.', required: true },
      {
        name: 'recursive',
        type: 'boolean',
        description: 'If `path` is a directory, walk subdirectories. Ignored when `path` is a file. Defaults to true.',
        required: false,
      },
      {
        name: 'language',
        type: 'string',
        description:
          'Restrict the walk to one language\'s file extensions and parse matching files with that grammar. One of: typescript, tsx, javascript, python, c, cpp, java. Strongly recommended for any directory scan on a large project.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const name = String(args.name ?? '').trim();
      const searchPath = String(args.path ?? '').trim();
      const recursive = flag(args.recursive) ?? true;
      const language = typeof args.language === 'string' && args.language.trim().length > 0
        ? args.language.trim()
        : undefined;
      if (!name) return JSON.stringify({ ok: false, error: 'name is required' });
      if (!searchPath) return JSON.stringify({ ok: false, error: 'path is required' });
      const scope = resolveSearchScope(language);
      if (scope.error) return JSON.stringify({ ok: false, error: scope.error });

      const matches: Array<SymbolRecord & { file: string }> = [];
      const resolved = resolvePath(searchPath);
      const started = Date.now();
      let scanned = 0;
      for await (const file of walkFiles(resolved, recursive, scope.exts)) {
        if (Date.now() - started >= DIRECTORY_SCAN_BUDGET_MS) break;
        scanned += 1;
        const parsed = await parseFile(file, scope.forceLang, name);
        if ('error' in parsed) continue;
        for (const sym of parsed.symbols) {
          if (symbolMatches(sym, name)) {
            matches.push({ ...sym, file });
          }
        }
      }
      return JSON.stringify({
        ok: true, name, path: searchPath, recursive, language, matches, ...scanStopped(started, scanned),
      });
    },
  };

  const referencingSymbols: Tool = {
    name: 'referencing_symbols',
    description:
      'Find every identifier-use of a given symbol name (excluding its own declaration line). `path` can be a single file or a directory; `recursive` controls whether subdirectories are walked. Each hit carries `file`, `line`, `column`, and `lineText` (the source line for inline context). ' +
      'Match on the bare identifier only (e.g. `set_header`, not `Response::set_header` or `set_header(...)`). ' +
      'Pass `language` to restrict the walk to one language — STRONGLY RECOMMENDED for directory scans on large codebases. ' +
      'Registered languages: typescript, tsx, javascript, python, c, cpp, java. `cpp` also walks C extensions (.c, .h, .cu, .cuh).',
    parameters: [
      { name: 'symbol', type: 'string', description: 'Symbol name to find references to (exact match).' + BARE_NAME_GUIDANCE, required: true },
      { name: 'path', type: 'string', description: 'File or directory path to search in.', required: true },
      {
        name: 'recursive',
        type: 'boolean',
        description: 'If `path` is a directory, walk subdirectories. Defaults to true.',
        required: false,
      },
      {
        name: 'language',
        type: 'string',
        description:
          'Restrict the walk to one language\'s file extensions and parse matching files with that grammar. One of: typescript, tsx, javascript, python, c, cpp, java. Strongly recommended for any directory scan on a large project.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const symbol = String(args.symbol ?? '').trim();
      const searchPath = String(args.path ?? '').trim();
      const recursive = flag(args.recursive) ?? true;
      const language = typeof args.language === 'string' && args.language.trim().length > 0
        ? args.language.trim()
        : undefined;
      if (!symbol) return JSON.stringify({ ok: false, error: 'symbol is required' });
      if (!searchPath) return JSON.stringify({ ok: false, error: 'path is required' });
      const scope = resolveSearchScope(language);
      if (scope.error) return JSON.stringify({ ok: false, error: scope.error });

      const refs: Array<{ file: string; line: number; column: number; lineText: string }> = [];
      const resolved = resolvePath(searchPath);
      const started = Date.now();
      let scanned = 0;
      for await (const file of walkFiles(resolved, recursive, scope.exts)) {
        if (Date.now() - started >= DIRECTORY_SCAN_BUDGET_MS) break;
        scanned += 1;
        const parsed = await parseFile(file, scope.forceLang, symbol);
        if ('error' in parsed) continue;
        for (const ref of findReferences(parsed, symbol)) {
          refs.push({ file, ...ref });
        }
      }
      return JSON.stringify({
        ok: true, symbol, path: searchPath, recursive, language, references: refs, ...scanStopped(started, scanned),
      });
    },
  };

  const symbolContents: Tool = {
    name: 'symbol_contents',
    description:
      'Return the source text of a named symbol in a file. If multiple declarations share the name (e.g. overloads, methods with the same name in different classes), all are returned. Each entry has `name`, `kind`, `container`, `startLine`, `endLine`, and `content` (the verbatim source span). Use this to read a specific function or class without reading the whole file. ' +
      'Match on the bare identifier only (e.g. `set_header`, not `Response::set_header` or `set_header(...)`).',
    parameters: [
      { name: 'symbol', type: 'string', description: 'Symbol name to fetch (exact match).' + BARE_NAME_GUIDANCE, required: true },
      { name: 'file', type: 'string', description: 'Path to the source file (relative or absolute).', required: true },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const symbol = String(args.symbol ?? '').trim();
      const file = String(args.file ?? '').trim();
      if (!symbol) return JSON.stringify({ ok: false, error: 'symbol is required' });
      if (!file) return JSON.stringify({ ok: false, error: 'file is required' });
      const parsed = await parseFile(resolvePath(file));
      if ('error' in parsed) return JSON.stringify({ ok: false, error: parsed.error });
      const lines = parsed.source.split('\n');
      const hits = parsed.symbols
        .filter((s) => symbolMatches(s, symbol))
        .map((s) => ({
          name: s.name,
          kind: s.kind,
          container: s.container,
          startLine: s.startLine,
          endLine: s.endLine,
          content: lines.slice(s.startLine - 1, s.endLine).join('\n'),
        }));
      return JSON.stringify({ ok: true, file, symbol, occurrences: hits });
    },
  };

  const replaceSymbol: Tool = {
    name: 'replace_symbol',
    description:
      'Replace the ENTIRE declaration of a named symbol (function, method, class, type, …) with new source text — the structural alternative to string-matching edits. The whole span of the declaration (signature through closing brace) is replaced verbatim with `new_content`, so `new_content` must be the complete new declaration including the signature, at the original indentation. ' +
      'If several declarations share the name (overloads, same-named methods on different classes), disambiguate with `container` (the enclosing class/namespace) or `start_line`; the tool errors with the candidate list otherwise. ' +
      'Match on the bare identifier only (e.g. `set_header`, not `Response::set_header` or `set_header(...)`).',
    parameters: [
      { name: 'symbol', type: 'string', description: 'Symbol name to replace (exact match).' + BARE_NAME_GUIDANCE, required: true },
      { name: 'file', type: 'string', description: 'Path to the source file (relative or absolute).', required: true },
      {
        name: 'new_content',
        type: 'string',
        description: 'Complete replacement source for the declaration, including the signature line(s). Written verbatim in place of the old span.',
        required: true,
      },
      {
        name: 'container',
        type: 'string',
        description: 'Optional: enclosing class/namespace, to disambiguate same-named declarations.',
        required: false,
      },
      {
        name: 'start_line',
        type: 'number',
        description: 'Optional: 1-based start line of the declaration to replace, to disambiguate same-named declarations.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const symbol = String(args.symbol ?? '').trim();
      const file = String(args.file ?? '').trim();
      const newContent = typeof args.new_content === 'string' ? args.new_content : '';
      if (!symbol) return JSON.stringify({ ok: false, error: 'symbol is required' });
      if (!file) return JSON.stringify({ ok: false, error: 'file is required' });
      if (!newContent.trim()) return JSON.stringify({ ok: false, error: 'new_content is required (the complete replacement declaration)' });
      const container = typeof args.container === 'string' && args.container.trim() ? args.container.trim() : undefined;
      const startLine = typeof args.start_line === 'number' ? args.start_line : undefined;

      const resolved = resolvePath(file);
      const parsed = await parseFile(resolved);
      if ('error' in parsed) return JSON.stringify({ ok: false, error: parsed.error });

      let hits = parsed.symbols.filter((s) => symbolMatches(s, symbol));
      if (container) hits = hits.filter((s) => (s.container ?? '') === container || (s.container ?? '').endsWith(`.${container}`) || s.container === container);
      if (startLine !== undefined) hits = hits.filter((s) => s.startLine === startLine);

      if (hits.length === 0) {
        return JSON.stringify({
          ok: false,
          error: `Symbol '${symbol}' not found in ${file}${container ? ` (container '${container}')` : ''}${startLine !== undefined ? ` (start_line ${startLine})` : ''}. Use show_structure or list_symbols to see what the file declares.`,
        });
      }
      if (hits.length > 1) {
        return JSON.stringify({
          ok: false,
          error: `Symbol '${symbol}' is ambiguous in ${file} — ${hits.length} declarations. Disambiguate with container or start_line.`,
          candidates: hits.map((s) => ({ name: s.name, kind: s.kind, container: s.container, startLine: s.startLine, endLine: s.endLine })),
        });
      }

      const target = hits[0];
      const lines = parsed.source.split('\n');
      const replacement = newContent.split('\n');
      const updated = [
        ...lines.slice(0, target.startLine - 1),
        ...replacement,
        ...lines.slice(target.endLine),
      ].join('\n');
      await fs.writeFile(resolved, updated, 'utf-8');
      return JSON.stringify({
        ok: true,
        file,
        symbol: target.name,
        kind: target.kind,
        container: target.container,
        replaced: { startLine: target.startLine, endLine: target.endLine },
        newLineCount: replacement.length,
        lineDelta: replacement.length - (target.endLine - target.startLine + 1),
      });
    },
  };

  // `replace_symbol` MODIFIES files, so it never rides a read-only grant:
  // it needs the explicit `file:structured_write` ability, or — for
  // pre-split workflow JSONs — the legacy `file:structured` combined with
  // a write-ish file ability (`file:edit`/`file:write`). States like the
  // coding council's explorers keep the navigation tools without gaining
  // write access.
  const canEdit =
    hasWrite || (hasLegacy && (abilities.includes('file:edit') || abilities.includes('file:write')));
  const readTools = hasRead
    ? [showStructure, listSymbols, findSymbol, referencingSymbols, symbolContents]
    : [];
  return canEdit ? [...readTools, replaceSymbol] : readTools;
}
