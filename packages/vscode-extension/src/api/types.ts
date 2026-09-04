/** Shared REST and SSE contract. Extension-only transport policy lives in client.ts/sse.ts. */
export {
  ALL_PROVIDERS,
  ApiError,
  MODEL_LISTING_PROVIDERS,
} from '@syndatis-agent/api-client';

export type {
  ChatWorkflowToolSpec,
  ConnectionConfig,
  CreateSessionParams,
  McpServerConfig,
  ModelId,
  ModelProvider,
  NativePluginManifest,
  PersonaConfig,
  RecentChatSummary,
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
  StateGraphConfig,
  WorkflowParameter,
  WorkflowRegistryEntry,
} from '@syndatis-agent/api-client';
