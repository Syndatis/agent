import { AlternateToolProvider } from '../classes/LLMExecutor.js';
import { XMLAlternateToolProvider } from '../classes/XMLAlternateToolProvider.js';

export { getAvailableToolHandlers } from './tool-handler-names.js';

export function createToolHandler(toolHandler: string): AlternateToolProvider {
  if (toolHandler == "XMLToolHandler") {
    return new XMLAlternateToolProvider();
  }
  throw new Error(`Unknown tool handler: ${toolHandler}`);
}
