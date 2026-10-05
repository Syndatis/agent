export type WorkStatus = 'planned' | 'active' | 'blocked' | 'done';

export interface WorkStatusFields {
  status?: WorkStatus;
  statusNote?: string;
  nextStep?: string;
}

export type CodingProvider = 'claude-code' | 'codex';
export type TaskExecutor = 'syndatis' | CodingProvider;
export interface ExecutionSettings {
  model?: string;
  effort?: string;
}
export interface ExecutorModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
}
export interface ExecutorModelCatalog {
  defaultModel?: string;
  models: ExecutorModel[];
  efforts: string[];
  warning?: string;
}
export interface CodingSessionParams extends ExecutionSettings {
  provider: CodingProvider;
  projectDirectory: string;
  projectId?: string;
  taskId?: string;
  title?: string;
  access?: 'read-only' | 'workspace-write';
  /** The session that spawned this one, when it was launched by another. */
  parentSessionId?: string;
}

export interface WorkspaceActivity {
  id: string;
  kind: 'chat' | 'workflow' | CodingProvider | 'coordinator';
  title: string;
  projectId: string;
  taskId: string;
  status: string;
  updatedAt: string;
  /** When the session began, where known. */
  createdAt?: string;
  summary: string;
  projectDirectory?: string;
  /** The session that spawned this one, when it was launched by another. */
  parentSessionId?: string;
}
