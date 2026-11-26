/**
 * Report Architecture Tool
 *
 * Analyzes a directory to detect project language and build system.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { detectArchitecture } from '../lib/architecture-detector.js';
import { harnessDirectory } from '../lib/working-directory.js';
import type { ArchitectureReport } from '../types/index.js';

/**
 * Create the report_architecture tool.
 *
 * This tool analyzes a directory to determine:
 * - Programming language (JavaScript/TypeScript, Python, C/C++, Java)
 * - Build system (npm/pnpm/bun, turbo/uv, cmake/ninja/make/vcproj, ant/maven/gradle)
 * - Key configuration files
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createReportArchitectureTool(): Tool {
  return {
    name: 'report_architecture',
    description: 'Analyze a directory to detect project language, build system, and key configuration files. Supports JavaScript/TypeScript, Python, C/C++, and Java projects.',
    parameters: [
      {
        name: 'directory',
        type: 'string',
        description: 'Path to the directory to analyze, absolute or relative to the run\'s working directory. Defaults to the working directory.',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const { directory } = params as { directory?: string };

        // Detect architecture
        const report = detectArchitecture(harnessDirectory(directory));

        // Return as JSON
        return JSON.stringify(report, null, 2);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const errorReport: ArchitectureReport = {
          isProject: false,
          language: null,
          buildSystem: null,
          configFiles: [],
          details: {
            error: errorMessage,
          },
        };

        return JSON.stringify(errorReport, null, 2);
      }
    },
  };
}
