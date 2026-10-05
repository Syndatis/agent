import { getWorkspaceRegistry } from '@syndatis-agent/core/services';
import type { WorkspaceActivity } from '@syndatis-agent/session-view';

import type { SessionManager } from '../sessions/SessionManager.js';

import type { ChatHistoryStore } from './ChatHistoryStore.js';
import type { SessionStore } from './SessionStore.js';

export class WorkspaceOverview {
  constructor(private manager: SessionManager, private history?: ChatHistoryStore, private workflows?: SessionStore) {}

  async get(projectId?: string, taskId?: string) {
    const registry = getWorkspaceRegistry();
    registry.ensureDefaults();
    const projects = registry.listProjects({ includeArchived: true }).map((project) => ({
      ...project, tasks: registry.listTasks(project.id, { includeArchived: true }),
    }));
    const [chats, workflows] = await Promise.all([
      this.history?.listActivity() ?? [], this.workflows?.listRecentWorkflows(200) ?? [],
    ]);
    const activities = new Map<string, WorkspaceActivity>();
    for (const chat of chats) activities.set(chat.id, {
      ...chat, ...registry.resolveScope(chat),
      status: ['running', 'waiting-input'].includes(chat.status) ? 'interrupted' : chat.status,
    });
    for (const workflow of workflows) activities.set(workflow.executionId, {
      id: workflow.executionId, kind: 'workflow', title: workflow.title ?? workflow.workflowPath,
      ...registry.resolveScope({ projectId: workflow.projectId ?? undefined, taskId: workflow.taskId ?? undefined }),
      status: workflow.status === 'running' ? 'interrupted' : workflow.status === 'paused' ? 'waiting-input' : workflow.status,
      updatedAt: workflow.updatedAt ?? workflow.startTime,
      createdAt: workflow.startTime,
      summary: workflow.summary ?? workflow.currentState ?? '',
      parentSessionId: workflow.parentSessionId ?? undefined,
    });
    for (const session of this.manager.listSessions()) {
      const meta = session.metadata ?? {};
      const previous = activities.get(session.id);
      const scope = registry.resolveScope({ projectId: String(meta.projectId ?? previous?.projectId ?? 'general'), taskId: String(meta.taskId ?? previous?.taskId ?? '') });
      const last = session.messages?.findLast((message) => message.role === 'assistant' && message.content);
      activities.set(session.id, {
        id: session.id,
        kind: meta.externalProvider === 'codex' || meta.externalProvider === 'claude-code' ? meta.externalProvider
          : meta.coordinator ? 'coordinator' : session.type,
        title: session.title ?? previous?.title ?? session.id,
        ...scope, status: session.status, updatedAt: session.updatedAt,
        createdAt: previous?.createdAt ?? session.createdAt,
        summary: session.error ?? last?.content.slice(0, 1200) ?? previous?.summary ?? '',
        projectDirectory: typeof meta.projectDirectory === 'string' ? meta.projectDirectory : previous?.projectDirectory,
        parentSessionId: typeof meta.parentSessionId === 'string' ? meta.parentSessionId : previous?.parentSessionId,
      });
    }
    return {
      generatedAt: new Date().toISOString(), projects,
      sessions: [...activities.values()]
        .filter((session) => (!projectId || session.projectId === projectId) && (!taskId || session.taskId === taskId))
        .sort((a, b) => timestamp(b.updatedAt) - timestamp(a.updatedAt)),
      historyLimits: { chats: 2000, workflows: 200 },
      historyMayBeTruncated: chats.length >= 2000 || workflows.length >= 200,
    };
  }
}

function timestamp(value: string): number {
  return Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z') || 0;
}
