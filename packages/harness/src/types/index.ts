/**
 * Type definitions for the @syndatis-agent/harness package.
 */

/**
 * Architecture report from report_architecture tool.
 */
export interface ArchitectureReport {
  /** Whether a known project was detected */
  isProject: boolean;
  /** Detected programming language */
  language: Language | null;
  /** Detected build system */
  buildSystem: BuildSystem | null;
  /** Key configuration files found */
  configFiles: string[];
  /** Additional details about the project */
  details: {
    [key: string]: unknown;
  };
}

/**
 * Supported programming languages.
 */
export type Language =
  | 'javascript'
  | 'typescript'
  | 'python'
  | 'c'
  | 'cpp'
  | 'java'
  | 'unknown';

/**
 * Supported build systems.
 */
export type BuildSystem =
  | 'npm'
  | 'pnpm'
  | 'bun'
  | 'turbo'
  | 'uv'
  | 'cmake'
  | 'ninja'
  | 'make'
  | 'vcproj'
  | 'ant'
  | 'maven'
  | 'gradle'
  | 'unknown';

/**
 * Result from build command execution.
 */
export interface BuildResult {
  /** Whether the build succeeded */
  success: boolean;
  /** Exit code from the build command */
  exitCode: number | null;
  /** Standard output from the build */
  stdout: string;
  /** Standard error output from the build */
  stderr: string;
  /** Error message if command failed */
  error?: string;
}

/**
 * Result from lint command execution.
 */
export interface LintResult {
  /** Whether linting passed (no errors) */
  success: boolean;
  /** Exit code from the lint command */
  exitCode: number | null;
  /** Parsed lint errors */
  errors: LintError[];
  /** Parsed lint warnings */
  warnings: LintWarning[];
  /** Raw output from lint command */
  rawOutput: string;
  /** Error message if command failed */
  error?: string;
}

/**
 * Individual lint error.
 */
export interface LintError {
  /** File where the error occurred */
  file: string;
  /** Line number */
  line: number;
  /** Column number */
  column?: number;
  /** Error message */
  message: string;
  /** Error code/rule (if available) */
  code?: string;
}

/**
 * Individual lint warning.
 */
export interface LintWarning {
  /** File where the warning occurred */
  file: string;
  /** Line number */
  line: number;
  /** Column number */
  column?: number;
  /** Warning message */
  message: string;
  /** Warning code/rule (if available) */
  code?: string;
}

/**
 * Result from find_files operation.
 */
export interface FindFilesResult {
  /** Array of matching files */
  files: FileMatch[];
  /** Total number of matches */
  count: number;
  /** Search directory */
  searchDirectory: string;
  /** Set when the search stopped at maxResults; more files may match */
  truncated?: boolean;
}

/**
 * Individual file match from find_files.
 */
export interface FileMatch {
  /** File path relative to search directory */
  path: string;
  /** Full absolute path */
  absolutePath: string;
  /** File size in bytes */
  size: number;
  /** Last modified timestamp */
  lastModified: Date;
  /** Matched content (if contentExpression was provided) */
  contentMatches?: string[];
}

/**
 * Result from run_and_report operation.
 */
export interface RunAndReportResult {
  /** Whether the command succeeded (exit code 0) */
  success: boolean;
  /** Exit code from the command */
  exitCode: number | null;
  /** Standard output */
  stdout: string;
  /** Standard error output */
  stderr: string;
  /** Command that was executed */
  command: string;
  /** Arguments that were passed */
  args?: string[];
  /** Error message if command failed to execute */
  error?: string;
}

/**
 * Result from curl operation.
 */
export interface CurlResult {
  /** Whether the request succeeded */
  success: boolean;
  /** HTTP status code */
  statusCode: number;
  /** Response headers */
  headers: Record<string, string>;
  /** Response body */
  body: string;
  /** Request URL */
  url: string;
  /** HTTP method used */
  method: string;
  /** Error message if request failed */
  error?: string;
}

/**
 * Options for running shell commands.
 */
export interface RunCommandOptions {
  /** Command to execute */
  command: string;
  /** Working directory, absolute or relative to the run's working directory (the default) */
  directory?: string;
  /** Arguments to pass to the command */
  args?: string[];
  /** Environment variables */
  env?: Record<string, string>;
  /** Timeout in milliseconds */
  timeout?: number;
  /** Whether to capture output */
  captureOutput?: boolean;
}
