/**
 * Starting a session from a phone: a persona chat in a directory, or a
 * workflow with its parameters typed in. The long-form launcher's custom
 * prompt, MCP and plugin pickers are desktop work; a persona carries all of
 * that already.
 */
import { isConnectionActive } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings, TaskExecutor } from '@syndatis-agent/session-view';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import ExecutionSelector from '../components/ExecutionSelector';
import {
  createAgentSession,
  getConnections,
  getDefaultConnectionId,
  getPersona,
  getPersonaPrompt,
  getPersonas,
  listProjects,
  listWorkflows,
  type ConnectionConfig,
  type PersonaConfig,
  type ProjectWithTasks,
  type WorkflowRegistryEntry,
  type WorkspaceScope,
} from '../lib/api';
import { errorText } from '../lib/error-text';
import {
  defaultTaskId,
  readRememberedScope,
  rememberScope,
  resolveScopeSelection,
  visibleProjects,
  visibleTasks,
} from '../lib/workspace-scope';

import { BackIcon } from './icons';
import styles from './mobile.module.css';

const DIR_KEY = 'syndatis.mobile.projectDir';

export interface WorkflowParam {
  name: string;
  label?: string;
  type?: string;
  required?: boolean;
  default?: unknown;
}

export function workflowParams(entry: WorkflowRegistryEntry | undefined): WorkflowParam[] {
  const raw = (entry?.config as { requiredParams?: WorkflowParam[] } | undefined)?.requiredParams;
  return Array.isArray(raw) ? raw : [];
}

/** Typed-in values as the workflow expects them; blanks fall to the workflow's defaults. */
export function coerceParams(params: WorkflowParam[], typed: Record<string, string>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const p of params) {
    const v = (typed[p.name] ?? '').trim();
    if (!v) continue;
    values[p.name] = p.type === 'number' ? Number(v) : p.type === 'boolean' ? v === 'true' : v;
  }
  return values;
}

export function missingParams(params: WorkflowParam[], typed: Record<string, string>): WorkflowParam[] {
  return params.filter((p) => p.required !== false && p.default === undefined && !(typed[p.name] ?? '').trim());
}

export const MobileLauncher: React.FC<{
  onCreated: (id: string) => void;
  onCancel: () => void;
  /** File the new session here (a project overview's "chat about this task"), not where the last one went. */
  initialScope?: WorkspaceScope;
}> = ({ onCreated, onCancel, initialScope }) => {
  // The scope asked for when the launcher opened; the projects load once.
  const askedScope = useRef(initialScope);
  const [executor, setExecutor] = useState<TaskExecutor>('syndatis');
  const [execution, setExecution] = useState<ExecutionSettings>({});
  const [access, setAccess] = useState<'read-only' | 'workspace-write'>('read-only');
  const [mode, setMode] = useState<'chat' | 'workflow'>('chat');
  const [title, setTitle] = useState('');
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [personas, setPersonas] = useState<PersonaConfig[]>([]);
  const [personaId, setPersonaId] = useState('');
  const [directory, setDirectory] = useState(() => {
    try {
      return localStorage.getItem(DIR_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [workflows, setWorkflows] = useState<WorkflowRegistryEntry[]>([]);
  const [workflowId, setWorkflowId] = useState('');
  const [params, setParams] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    Promise.all([
      listProjects().catch(() => [] as ProjectWithTasks[]),
      getConnections().catch(() => [] as ConnectionConfig[]),
      getDefaultConnectionId().catch(() => null),
      getPersonas().catch(() => [] as PersonaConfig[]),
      listWorkflows().catch(() => [] as WorkflowRegistryEntry[]),
    ]).then(([projs, conns, defaultConn, ps, wfs]) => {
      if (!alive) return;
      setProjects(projs);
      const scope = resolveScopeSelection(projs, askedScope.current ?? readRememberedScope());
      setProjectId(scope.projectId);
      setTaskId(scope.taskId);
      // A deactivated connection (out of credit, say) is not offered, nor started on as the default.
      const active = conns.filter((c) => isConnectionActive(c));
      setConnections(active);
      setConnectionId(active.find((c) => c.id === defaultConn)?.id ?? active[0]?.id ?? '');
      setPersonas(ps);
      setPersonaId(ps[0]?.id ?? '');
      setWorkflows(wfs);
      setWorkflowId(wfs[0]?.id ?? '');
    });
    return () => {
      alive = false;
    };
  }, []);

  const project = projects.find((p) => p.id === projectId);
  const tasks = useMemo(() => visibleTasks(project), [project]);
  const workflow = workflows.find((w) => w.id === workflowId);
  const wfParams = useMemo(() => workflowParams(workflow), [workflow]);

  const start = async () => {
    setError(null);
    setBusy(true);
    try {
      rememberScope({ projectId, taskId });
      let id: string;
      if (executor !== 'syndatis') {
        if (!directory.trim()) throw new Error('Enter the working directory on the server.');
        id = await createAgentSession({ type: 'coding', provider: executor, ...execution, access, projectDirectory: directory.trim(), projectId, taskId, title: title.trim() || undefined });
      } else if (mode === 'chat') {
        if (!connectionId) throw new Error('Pick a connection.');
        if (!personaId) throw new Error('Pick a persona.');
        const dir = directory.trim();
        if (!dir) throw new Error('Enter the project directory on the server.');
        try {
          localStorage.setItem(DIR_KEY, dir);
        } catch {
          // remembered only when storage allows
        }
        const persona = await getPersona(personaId);
        const prompt =
          persona.systemPrompt?.trim() || (await getPersonaPrompt(personaId).catch(() => '')) || undefined;
        id = await createAgentSession({
          type: 'chat',
          ...execution,
          connectionId,
          personaId,
          systemPrompt: prompt,
          title: title.trim() || undefined,
          projectDirectory: dir,
          projectId,
          taskId,
          mcpServers: persona.mcpServers?.length ? persona.mcpServers : undefined,
          nativePlugins: persona.nativePlugins?.length ? persona.nativePlugins : undefined,
          workflows: persona.workflows?.length ? persona.workflows : undefined,
        });
      } else {
        if (!workflowId) throw new Error('Pick a workflow.');
        const missing = missingParams(wfParams, params);
        if (missing.length) throw new Error(`Fill in: ${missing.map((p) => p.label ?? p.name).join(', ')}`);
        id = await createAgentSession({
          type: 'workflow',
          ...execution,
          workflowId,
          params: coerceParams(wfParams, params),
          title: title.trim() || undefined,
          connectionId: connectionId || undefined,
          projectId,
          taskId,
        });
      }
      onCreated(id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.screen} data-testid="mobile-launcher">
      <header className={styles.topBar}>
        <button type="button" className={styles.iconButton} onClick={onCancel} aria-label="Cancel">
          <BackIcon />
        </button>
        <div className={styles.topTitle}>New session</div>
      </header>
      <div className={styles.scroll}>
        <div className={styles.form}>
          <div className={styles.segmented} role="group" aria-label="Kind">
            <button type="button" className={styles.segment} aria-pressed={mode === 'chat'} onClick={() => setMode('chat')}>
              Chat
            </button>
            <button
              type="button"
              className={styles.segment}
              aria-pressed={mode === 'workflow'}
              disabled={executor !== 'syndatis'} onClick={() => setMode('workflow')}
            >
              Workflow
            </button>
          </div>
          {error && (
            <div className={styles.banner} role="alert">
              {error}
            </div>
          )}
          <label className={styles.field}>
            <span className={styles.label}>Title (optional)</span>
            <input className={styles.input} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Project</span>
            <select
              className={styles.select}
              value={projectId}
              onChange={(e) => {
                const next = e.target.value;
                setProjectId(next);
                const p = projects.find((x) => x.id === next);
                setTaskId(visibleTasks(p)[0]?.id ?? defaultTaskId(next));
              }}
            >
              {visibleProjects(projects).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Task</span>
            <select className={styles.select} value={taskId} onChange={(e) => setTaskId(e.target.value)}>
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <ExecutionSelector executor={executor} onExecutorChange={(value) => { setExecutor(value); setMode('chat'); }} settings={execution} onChange={setExecution} connections={connections} connectionId={connectionId} onConnectionChange={setConnectionId} disabled={busy} />
          {executor !== 'syndatis' ? <>
            <label className={styles.field}>Working directory on server<input className={styles.input} value={directory} onChange={(e) => setDirectory(e.target.value)} required /></label>
            <label className={styles.field}>Access<select className={styles.select} value={access} onChange={(e) => setAccess(e.target.value as typeof access)}><option value="read-only">Read only</option><option value="workspace-write">Allow workspace changes</option></select></label>
          </> : mode === 'chat' ? (
            <>
              <label className={styles.field}>
                <span className={styles.label}>Persona</span>
                <select className={styles.select} value={personaId} onChange={(e) => setPersonaId(e.target.value)}>
                  {personas.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name || p.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.field}>
                <span className={styles.label}>Project directory (on the server)</span>
                <input
                  className={styles.input}
                  value={directory}
                  onChange={(e) => setDirectory(e.target.value)}
                  placeholder="/home/me/project"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  data-testid="mobile-directory"
                />
              </label>
            </>
          ) : (
            <>
              <label className={styles.field}>
                <span className={styles.label}>Workflow</span>
                <select
                  className={styles.select}
                  value={workflowId}
                  onChange={(e) => {
                    setWorkflowId(e.target.value);
                    setParams({});
                  }}
                >
                  {workflows.map((w) => (
                    <option key={w.id} value={w.id}>
                      {(w.config as { name?: string }).name ?? w.id}
                    </option>
                  ))}
                </select>
              </label>
              {wfParams.map((p) => (
                <label key={p.name} className={styles.field}>
                  <span className={styles.label}>
                    {p.label ?? p.name}
                    {p.required === false || p.default !== undefined ? '' : ' *'}
                  </span>
                  <input
                    className={styles.input}
                    value={params[p.name] ?? ''}
                    placeholder={p.default !== undefined ? String(p.default) : ''}
                    onChange={(e) => setParams((prev) => ({ ...prev, [p.name]: e.target.value }))}
                  />
                </label>
              ))}
            </>
          )}
          <button
            type="button"
            className={styles.primary}
            onClick={() => void start()}
            disabled={busy}
            data-testid="mobile-start"
          >
            {busy ? 'Starting…' : 'Start'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default MobileLauncher;
