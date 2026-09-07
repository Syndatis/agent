export type {
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
} from '@syndatis-agent/session-view';

export interface ConnectionConfig {
  id: string;
  name: string;
  provider: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeout?: number;
  contextWindow?: number;
  maxCompletionTokens?: number;
  maxParallel?: number;
  metadata?: Record<string, unknown>;
}

export interface PersonaConfig {
  id: string;
  name: string;
  description?: string;
  mcpServers?: string[];
  nativePlugins?: string[];
  allowedNativeTools?: string[];
  allowedSubagents?: string[];
  workflows?: Array<{ workflowId: string; pinnedParams?: Record<string, unknown> }>;
  systemPrompt?: string;
  promptFile?: string;
  connectionId?: string;
  provider?: string;
  baseUrl?: string;
  model?: string;
  metadata?: Record<string, unknown>;
}

export interface WorkflowParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'connection' | 'projectDirectory';
  description?: string;
  required?: boolean;
  defaultValue?: unknown;
  multiline?: boolean;
  enum?: (string | number)[];
  label?: string;
  placeholder?: string;
}

export interface StateGraphConfig {
  name: string;
  version?: string;
  description?: string;
  inputParameters?: WorkflowParameter[];
  iterative?: boolean;
  descriptiveModeDefault?: boolean;
  defaultParams?: Record<string, unknown>;
  tags?: string[];
  [key: string]: unknown;
}

export interface McpServerConfig {
  name: string;
  command: string;
  type?: 'stdio';
  args?: string[];
  env?: Record<string, string>;
  capabilities?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface ModelId { id: string }

export interface RecentChatSummary {
  sessionId: string;
  modelName?: string;
  systemPrompt?: string;
  title?: string;
  createdAt: string;
  projectDirectory?: string;
}

export interface WorkflowRegistryEntry {
  id: string;
  config: StateGraphConfig;
}

export interface NativePluginManifest {
  name: string;
  version?: string;
  description?: string;
  abilities: string[];
  tools: Array<{ name: string; description?: string }>;
}

export interface ChatWorkflowToolSpec {
  workflowId: string;
  pinnedParams?: Record<string, unknown>;
}

export type ModelProvider =
  | 'openai'
  | 'anthropic'
  | 'mistral'
  | 'gemini'
  | 'lmstudio'
  | 'ollama'
  | 'openai-compatible';

export type CreateSessionParams =
  | {
      type: 'chat';
      connectionId?: string;
      personaId?: string;
      systemPrompt?: string;
      title?: string;
      projectDirectory?: string;
      mcpServers?: string[];
      nativePlugins?: string[];
      workflows?: ChatWorkflowToolSpec[];
      /**
       * Require a `wfDescription` on every tool call in the chat and its
       * subagents. Server default is on; only ever send `false`.
       */
      descriptiveMode?: boolean;
    }
  | {
      type: 'workflow';
      workflowId?: string;
      workflowPath?: string;
      params?: Record<string, unknown>;
      title?: string;
      connectionId?: string;
      descriptiveMode?: boolean;
      logToFile?: boolean;
      iterative?: boolean;
    };

export const MODEL_LISTING_PROVIDERS: ModelProvider[] = [
  'openai', 'anthropic', 'mistral', 'gemini', 'lmstudio', 'ollama', 'openai-compatible',
];

export const ALL_PROVIDERS = [
  'openai', 'anthropic', 'mistral', 'gemini', 'lmstudio', 'ollama',
  'openrouter', 'openai-compatible', 'chutes',
] as const;

export interface RequestOptions {
  providerApiKey?: string;
}
