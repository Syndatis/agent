/**
 * Tools Index
 *
 * Exports all harness tools for easy import.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { createBuildTool } from './BuildTool.js';
import { createCurlTool } from './CurlTool.js';
import { createFindFilesTool } from './FindFilesTool.js';
import { createLintTool } from './LintTool.js';
import { createRecordEntryTool } from './RecordEntryTool.js';
import { createRecordIdsTool } from './RecordIdsTool.js';
import { createReportArchitectureTool } from './ReportArchitectureTool.js';
import { createRunAndReportTool } from './RunAndReportTool.js';

/**
 * Get all harness tools as an array.
 *
 * @returns Array of all available tools
 */
export function getAllTools(): Tool[] {
  return [
    createReportArchitectureTool(),
    createBuildTool(),
    createLintTool(),
    createFindFilesTool(),
    createRunAndReportTool(),
    createCurlTool(),
    createRecordIdsTool(),
    createRecordEntryTool(),
  ];
}

// Export individual tool creators
export { createReportArchitectureTool };
export { createBuildTool };
export { createLintTool };
export { createFindFilesTool };
export { createRunAndReportTool };
export { createCurlTool };
export { createRecordIdsTool };
export { createRecordEntryTool };

// Re-export types
export type { Tool };
