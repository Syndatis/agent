/**
 * `code-structure` — native plugin exposing the tree-sitter–backed
 * structural code tools to chats and personas.
 *
 * The tools themselves live in `agents/file-structured-tools.ts` and
 * have always been available to WORKFLOW states via the
 * `file:structured` ability; this plugin makes the same set pickable as
 * a native plugin so ordinary chat sessions get symbol-level navigation
 * and editing (outline a file, list/find symbols, find usages, fetch or
 * replace a declaration) without an MCP server.
 *
 * Paths in tool calls resolve against the effective working directory
 * (AsyncLocalStorage) at CALL time, so chat sessions scoped to a project
 * directory resolve relative paths inside that project.
 */
import {
  createFileStructuredTools,
  FILE_STRUCTURED_ABILITY,
  FILE_STRUCTURED_READ_ABILITY,
  FILE_STRUCTURED_WRITE_ABILITY,
} from '../../../agents/file-structured-tools.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import type { NativePlugin } from '../../types.js';

export function createCodeStructurePlugin(): NativePlugin {
  // Chats that pick this plugin get the full set including the editing
  // tool; the explicit read/write abilities unlock both halves.
  const tools = createFileStructuredTools(
    () => getEffectiveWorkingDirectory(),
    [FILE_STRUCTURED_READ_ABILITY, FILE_STRUCTURED_WRITE_ABILITY],
  );
  const readOnly = tools.filter((t) => t.name !== 'replace_symbol').map((t) => t.name);
  return {
    name: 'code-structure',
    version: '0.2.0',
    description:
      'Tree-sitter-backed structural code tools: outline a file (show_structure), list/find symbols, ' +
      'find usages (referencing_symbols), fetch a declaration (symbol_contents), and replace a whole ' +
      'declaration in place (replace_symbol). TypeScript/TSX/JS/JSX/Python/C/C++.',
    abilities: {
      [FILE_STRUCTURED_READ_ABILITY]: readOnly,
      [FILE_STRUCTURED_WRITE_ABILITY]: ['replace_symbol'],
      // Legacy alias: pre-split workflow JSONs grant `file:structured`
      // for navigation-only access.
      [FILE_STRUCTURED_ABILITY]: readOnly,
    },
    tools: tools.map((tool) => ({ ...tool, readOnly: tool.name !== 'replace_symbol' })),
  };
}
