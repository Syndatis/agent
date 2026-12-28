import { basename } from 'node:path';

import { GENERAL_PROJECT_ID, getWorkspaceRegistry } from '@syndatis-agent/core/services';
import { isCodingProvider, type WorkspaceActivity } from '@syndatis-agent/session-view';

import type { SessionManager } from '../sessions/SessionManager.js';
import type { SessionSnapshot } from '../sessions/types.js';

import type { ChatHistoryStore } from './ChatHistoryStore.js';
import type { SessionStore } from './SessionStore.js';
import { storedTimeIso, storedTimeMs } from './sqlite-time.js';
import { MAINTENANCE_WORKFLOWS } from './TaskDashboard.js';

/** A live workflow session's execution id (a run started this boot has a session id of its own). */
export function executionIdOf(snapshot: Pick<SessionSnapshot, 'type' | 'metadata'>): string | undefined {
  const id = snapshot.type === 'workflow' ? snapshot.metadata?.executionId : undefined;
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * A loaded session as an activity entry. What its head does not carry (a
 * workflow session's scope, title and parent) comes from its stored row,
 * `previous`, when there is one.
 */
export function liveActivity(session: SessionSnapshot, lastText: string | undefined, previous?: WorkspaceActivity): WorkspaceActivity {
  const meta = session.metadata ?? {};
  const scope = getWorkspaceRegistry().resolveScope({
    projectId: String(meta.projectId ?? previous?.projectId ?? 'general'),
    taskId: String(meta.taskId ?? previous?.taskId ?? ''),
  });
  return {
    id: session.id,
    kind: isCodingProvider(meta.externalProvider) ? meta.externalProvider
      : meta.coordinator ? 'coordinator' : session.type,
    title: session.title ?? previous?.title ?? session.id,
    ...scope, status: session.status, updatedAt: session.updatedAt,
    createdAt: previous?.createdAt ?? session.createdAt,
    summary: session.error ?? lastText?.slice(0, 1200) ?? previous?.summary ?? '',
    projectDirectory: typeof meta.projectDirectory === 'string' ? meta.projectDirectory : previous?.projectDirectory,
    parentSessionId: typeof meta.parentSessionId === 'string' ? meta.parentSessionId : previous?.parentSessionId,
  };
}

export class WorkspaceOverview {
  constructor(private manager: SessionManager, private history?: ChatHistoryStore, private workflows?: SessionStore) {}

  /** Every chat and workflow run nobody spawned, for the research map. No live state: a title and a summary are enough there. */
  async topLevelSessions(): Promise<WorkspaceActivity[]> {
    const [chats, workflows] = await Promise.all([
      this.history?.listActivity(2000, undefined, true) ?? [], this.workflows?.listRecentWorkflows(200) ?? [],
    ]);
    return [...chats, ...workflows.filter((run) => !run.parentSessionId && !MAINTENANCE_WORKFLOWS.has(basename(run.workflowPath, '.json'))).map((run): WorkspaceActivity => ({
      id: run.executionId, kind: 'workflow', title: run.title ?? run.workflowPath, projectId: run.projectId ?? GENERAL_PROJECT_ID, taskId: run.taskId ?? '',
      status: run.status, updatedAt: storedTimeIso(run.updatedAt ?? run.startTime), createdAt: storedTimeIso(run.startTime), summary: '',
    }))];
  }

  async get(projectId?: string, taskId?: string) {
    const registry = getWorkspaceRegistry();
    registry.ensureDefaults();
    const projects = registry.listProjects({ includeArchived: true }).map((project) => ({
      ...project, tasks: registry.listTasks(project.id, { includeArchived: true }),
    }));
    // One project's chats are picked in SQL. General also takes the sessions of
    // deleted projects (`resolveScope`), so it is filtered after resolving.
    const stored = projectId && projectId !== GENERAL_PROJECT_ID ? projectId : undefined;
    const [chats, workflows] = await Promise.all([
      this.history?.listActivity(2000, stored) ?? [], this.workflows?.listRecentWorkflows(200) ?? [],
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
      // The live session and the run's stored row are one entry, under the session's id.
      const executionId = executionIdOf(session);
      const stored = executionId && executionId !== session.id ? activities.get(executionId) : undefined;
      if (stored) activities.delete(executionId!);
      const previous = activities.get(session.id) ?? stored;
      activities.set(session.id, liveActivity(session, this.manager.getSession(session.id)?.lastAssistantText(), previous));
    }
    return {
      generatedAt: new Date().toISOString(), projects,
      sessions: [...activities.values()]
        .filter((session) => (!projectId || session.projectId === projectId) && (!taskId || session.taskId === taskId))
        .sort((a, b) => storedTimeMs(b.updatedAt) - storedTimeMs(a.updatedAt)),
      historyLimits: { chats: 2000, workflows: 200 },
      historyMayBeTruncated: chats.length >= 2000 || workflows.length >= 200,
    };
  }
}
