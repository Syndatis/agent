/**
 * MCP Server management types and interfaces
 * Provides comprehensive type definitions and runtime values for managing MCP servers
 */

/**
 * MCP server status enumeration
 * Represents the current state of an MCP server
 */
export enum McpServerStatus {
  /** Server is active and ready to use */
  ACTIVE = 'active',
  /** Server is inactive but can be activated */
  INACTIVE = 'inactive',
  /** Server is in the process of starting */
  STARTING = 'starting',
  /** Server has encountered an error */
  ERROR = 'error'
}

/**
 * MCP server configuration
 * Defines all the necessary parameters to configure and manage an MCP server
 */
export interface McpServerConfig {
  /** Unique identifier for this MCP server */
  name: string;
  /** Communication transport. Only stdio is currently supported. */
  type?: 'stdio';
  /** Command to execute the MCP server */
  command: string;
  /** Arguments to pass to the command */
  args?: string[];
  /** Environment variables for the server */
  env?: Record<string, string>;
  /** Server capabilities and features */
  capabilities?: Record<string, unknown>;
  /** Additional metadata for the server */
  metadata?: Record<string, unknown>;
}

/**
 * MCP configuration file structure
 * Represents the complete MCP server configuration stored in ~/.synagent/mcp.json
 */
export interface McpConfig {
  /** Array of MCP server configurations */
  servers: McpServerConfig[];
}

/**
 * Runtime MCP server object
 * Represents an active or inactive MCP server with its current state
 */
export interface McpServer {
  /** Configuration used to create this server */
  config: McpServerConfig;
  /** Current status of the server */
  status: McpServerStatus;
  /** Timestamp of when the server was last used */
  lastUsed?: Date;
  /** Error message if the server is in error state */
  errorMessage?: string;
  /** Process ID if the server is running */
  processId?: number;
  /** Health check method to verify server viability */
  healthCheck(): Promise<boolean>;
}

/**
 * MCP server validation result
 * Contains validation status and any error messages
 */
export interface McpServerValidation {
  /** Whether the configuration is valid */
  isValid: boolean;
  /** Array of validation error messages */
  errors: string[];
}
