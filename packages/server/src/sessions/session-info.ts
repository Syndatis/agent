/**
 * The facts behind a session's info button: when it started, how many turns
 * it has run, what it runs on, and the project and task it is filed under.
 */
import { ConnectionService, getWorkspaceRegistry } from '@syndatis-agent/core/services';
import { defaultTaskId, GENERAL_PROJECT_ID } from '@syndatis-agent/core/services/workspace/index';
import type { SessionInfo } from '@syndatis-agent/session-view';

import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';

import type { Session } from './Session.js';

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

export async function readSessionInfo(session: Session, store?: ChatHistoryStore): Promise<SessionInfo> {
  const head = session.getHead();
  const meta = head.metadata ?? {};
  const turnUnit = head.type === 'workflow' ? 'model-call' as const : 'message' as const;
  // Events wait a moment before they are stored; one that cannot be stored now is counted next time.
  await session.flush().catch(() => {});
  // A workflow run's events are stored under its execution id.
  const turns = store ? await store.countTurns(text(meta.executionId) ?? session.id, turnUnit) : 0;

  const connectionId = text(meta.connectionId);
  const connection = connectionId ? await ConnectionService.getConnection(connectionId).catch(() => null) : null;
  const agent = text(meta.externalProvider);
  const model = text(meta.model) ?? text(connection?.model);
  const effort = text(meta.effort);

  const registry = getWorkspaceRegistry();
  const projectId = text(meta.projectId) ?? GENERAL_PROJECT_ID;
  const taskId = text(meta.taskId) ?? defaultTaskId(projectId);
  return {
    id: session.id,
    type: head.type,
    startedAt: head.createdAt,
    turns,
    turnUnit,
    ...(connectionId ? { connection: { id: connectionId, ...(connection ? { name: connection.name || connectionId } : {}) } } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    project: { id: projectId, name: registry.getProject(projectId)?.name ?? projectId },
    task: { id: taskId, name: registry.getTask(taskId)?.name ?? taskId },
  };
}
