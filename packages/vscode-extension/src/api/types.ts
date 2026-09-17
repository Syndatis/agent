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
  Project,
  ProjectWithTasks,
  RecentChatSummary,
  ScopeChanges,
  ScopeDeletionResult,
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
  StateGraphConfig,
  Task,
  WorkflowParameter,
  WorkflowRegistryEntry,
  WorkspaceScope,
} from '@syndatis-agent/api-client';

/** The knowledge-base contract, which the shared client does not carry. */
export type {
  KnowledgeAvailability,
  KnowledgeConfidence,
  KnowledgeEntry,
  KnowledgeEntryChanges,
  KnowledgeEntryQuery,
  KnowledgeRelations,
  KnowledgeScope,
  KnowledgeScopeSummary,
  KnowledgeStatus,
  KnowledgeTopic,
} from './knowledge-types';
