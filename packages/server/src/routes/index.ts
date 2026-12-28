import type { Application } from 'express';

import { ARTIFACTS_ROUTE, type ArtifactLinker } from '../services/ArtifactLinks.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import { DELIVERABLES_ROUTE, type DeliverableLinker } from '../services/DeliverableLinks.js';
import type { DiskWatch } from '../services/DiskWatch.js';
import type { JobScheduler } from '../services/JobScheduler.js';
import type { KnowledgeConsolidation } from '../services/KnowledgeConsolidation.js';
import { knowledgeMcpBridge, KNOWLEDGE_MCP_PATH } from '../services/KnowledgeMcpBridge.js';
import type { MeshService } from '../services/mesh/MeshService.js';
import type { ResearchMap } from '../services/research/ResearchMap.js';
import { ScopeDeletionJournal } from '../services/scope-deletion.js';
import type { ServerRestart } from '../services/ServerRestart.js';
import type { SessionStore } from '../services/SessionStore.js';
import type { TodoService } from '../services/TodoService.js';
import type { UpdateWatch } from '../services/UpdateWatch.js';
import type { SessionManager } from '../sessions/SessionManager.js';

import { createAgentConnectionsRouter } from './agentConnectionsRoutes.js';
import { createAppearanceRouter } from './appearanceRoutes.js';
import { createArtifactsRouter } from './artifactsRoutes.js';
import { createChatHistoryRouter } from './chatHistoryRoutes.js';
import { createCompletionRouter } from './completionRoutes.js';
import { createConnectionsRouter } from './connectionsRoutes.js';
import { createDashboardRouter } from './dashboardRoutes.js';
import { createDeliverablesRouter } from './deliverablesRoutes.js';
import { createDiskRouter } from './diskRoutes.js';
import { createExecutorRouter } from './executorRoutes.js';
import { createHardwareQueueRouter } from './hardwareQueueRoutes.js';
import { createJobsRouter } from './jobsRoutes.js';
import { createKnowledgeRouter } from './knowledgeRoutes.js';
import { createMcpServersRouter } from './mcpServersRoutes.js';
import { createMeshRouter } from './meshRoutes.js';
import { createModelRouter } from './modelRoutes.js';
import { createPermissionsRouter } from './permissionsRoutes.js';
import { createPersonasRouter } from './personasRoutes.js';
import { createPluginsRouter } from './pluginsRoutes.js';
import { createProjectFilesRouter } from './projectFilesRoutes.js';
import { createPromptsRouter } from './promptsRoutes.js';
import { createResearchMapRouter } from './researchMapRoutes.js';
import { createSelfImprovementRouter } from './selfImprovementRoutes.js';
import { createSessionsRouter } from './sessionsRoutes.js';
import { createStreamTicketsRouter } from './streamTickets.js';
import { createSystemRouter } from './systemRoutes.js';
import { createTodosRouter } from './todosRoutes.js';
import { createUpdatesRouter } from './updatesRoutes.js';
import { createWorkflowEditorRouter } from './workflowEditorRoutes.js';
import { createWorkflowHistoryRouter } from './workflowHistoryRoutes.js';
import { createWorkflowsRouter } from './workflowsRoutes.js';
import { createTasksRouter, createWorkspaceRouter } from './workspaceRoutes.js';

export interface MountRoutesOptions {
  sessionManager: SessionManager;
  chatHistoryStore: ChatHistoryStore;
  sessionStore: SessionStore;
  /** The scheduled knowledge-base consolidation, behind /api/knowledge/duplicates. */
  consolidation?: KnowledgeConsolidation;
  restart?: ServerRestart;
  /** Signs and resolves deliverable links; without it /api/deliverables is not mounted. */
  deliverables?: DeliverableLinker;
  /** Signs artifact links; without it /api/artifacts is not mounted. */
  artifacts?: ArtifactLinker;
  /** The disk-space watch; without it /api/disk is not mounted. */
  disk?: DiskWatch;
  /** Updates from the upstream repository; without it /api/updates is not mounted. */
  updates?: UpdateWatch;
  /** The TODO store and its invalidations; without it /api/todos is not mounted. */
  todos?: TodoService;
  /** The research map; without it /api/research-map is not mounted. */
  research?: ResearchMap;
  /** Scheduled jobs; without them /api/jobs is not mounted. */
  jobs?: JobScheduler;
  /** Connections to other instances; without it /api/mesh is not mounted. */
  mesh?: MeshService;
}

/**
 * Attach the REST and SSE routes.
 *
 * Each domain router is mounted under its own prefix. Stateless routers
 * are constructed here; stateful ones (e.g. sessions) receive their
 * dependencies through `options`.
 */
export function mountRoutes(app: Application, options: MountRoutesOptions): void {
  app.use('/api/self-improvement', createSelfImprovementRouter(options.sessionManager));
  app.use('/api/session-completions', createCompletionRouter(options.chatHistoryStore, options.sessionStore));
  if (options.restart) app.use('/api/system', createSystemRouter(options.restart));
  app.use(KNOWLEDGE_MCP_PATH, knowledgeMcpBridge.router());
  app.use('/api/connections', createAgentConnectionsRouter());
  app.use('/api/connections', createConnectionsRouter());
  app.use('/api/executors', createExecutorRouter());
  app.use('/api/permissions', createPermissionsRouter(options.sessionManager));
  app.use('/api/personas', createPersonasRouter());
  app.use('/api/mcp-servers', createMcpServersRouter());
  app.use('/api/plugins', createPluginsRouter());
  app.use('/api/project-files', createProjectFilesRouter(options.sessionManager));
  if (options.deliverables) app.use(DELIVERABLES_ROUTE, createDeliverablesRouter(options.deliverables, () => options.chatHistoryStore.listWorkingDirectories()));
  if (options.artifacts) app.use(ARTIFACTS_ROUTE, createArtifactsRouter(options.artifacts));
  app.use('/api/appearance', createAppearanceRouter());
  if (options.disk) app.use('/api/disk', createDiskRouter(options.disk));
  if (options.research) app.use('/api/research-map', createResearchMapRouter(options.research));
  if (options.jobs) app.use('/api/jobs', createJobsRouter(options.jobs));
  if (options.updates) app.use('/api/updates', createUpdatesRouter(options.updates));
  if (options.todos) app.use('/api/todos', createTodosRouter(options.todos));
  if (options.mesh) app.use('/api/mesh', createMeshRouter(options.mesh));
  app.use('/api/stream-tickets', createStreamTicketsRouter());
  app.use('/api/models', createModelRouter());
  app.use('/api/prompts', createPromptsRouter());
  app.use('/api/workflows', createWorkflowsRouter());
  app.use('/api/workflow-editor', createWorkflowEditorRouter(options.sessionManager));
  app.use('/api/agent-sessions', createSessionsRouter(options.sessionManager));
  app.use('/api/hardware-queue', createHardwareQueueRouter(options.sessionManager));
  app.use('/api/dashboard', createDashboardRouter(options.sessionManager.dashboard));
  app.use('/api/knowledge', createKnowledgeRouter({ consolidation: options.consolidation }));
  // One record of deletions that stopped part-way, for both routers; the
  // loaded sessions of a deleted project or task are re-filed with the stored ones.
  const scopeDeletion = {
    journal: new ScopeDeletionJournal(),
    refile: (deleted: { projectIds: string[]; taskIds: string[] }, home: { projectId: string; taskId: string }) => options.sessionManager.refileSessions(deleted, home),
  };
  app.use('/api/projects', createWorkspaceRouter(options.chatHistoryStore, options.todos, scopeDeletion));
  app.use('/api/tasks', createTasksRouter(options.chatHistoryStore, options.todos, scopeDeletion));
  app.use(
    '/api/chat-history',
    createChatHistoryRouter(options.chatHistoryStore, options.sessionManager, options.sessionStore),
  );
  app.use('/api/workflow-history', createWorkflowHistoryRouter(options.sessionStore));
}
