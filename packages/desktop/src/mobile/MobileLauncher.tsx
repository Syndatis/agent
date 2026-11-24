/**
 * Starting a session from a phone: a persona chat or a Claude Code / Codex
 * session in a directory, or a workflow with its parameters typed in. The
 * long-form launcher's custom prompt, MCP and plugin pickers are desktop
 * work; a persona carries all of that already.
 *
 * The directory starts as the project's own (its `defaultDirectory`), else
 * the last one a session started in, and the directories recent sessions ran
 * in are offered under the field. One is remembered only once the server has
 * started a session in it: a mistyped path kept coming back as the default.
 */
import { isConnectionActive } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings, TaskExecutor } from '@syndatis-agent/session-view';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import ExecutionSelector from '../components/ExecutionSelector';
import {
  ApiError,
  createAgentSession,
  getConnections,
  getDefaultConnectionId,
  getPersona,
  getPersonaPrompt,
  getPersonas,
  getRecentChats,
  listProjects,
  listWorkflows,
  type ConnectionConfig,
  type PersonaConfig,
  type ProjectWithTasks,
  type RecentChatSummary,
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
import { shortPath } from './MobileProjects';
import projectsCss from './projects.module.css';

const DIR_KEY = 'syndatis.mobile.projectDir';

export function readRememberedDirectory(): string {
  try {
    return localStorage.getItem(DIR_KEY) ?? '';
  } catch {
    return '';
  }
}

function rememberDirectory(directory: string | null): void {
  try {
    if (directory) localStorage.setItem(DIR_KEY, directory);
    else localStorage.removeItem(DIR_KEY);
  } catch {
    // remembered only when storage allows
  }
}

/** Working data of a run (scratch worktrees, the dashboard chat's folder): no place to start a session. */
const WORKING_DATA = /\/\.synagent(\/|$)/;
const SUGGESTIONS = 6;

/**
 * Directories to offer for a new session in `projectId`, best first: the
 * project's own, those its recent sessions ran in, those other recent
 * sessions ran in, then other projects' own. Never one the server refused.
 */
export function directorySuggestions(input: {
  projectId: string;
  projects: ProjectWithTasks[];
  recent: RecentChatSummary[];
  refused?: ReadonlySet<string>;
  limit?: number;
}): string[] {
  const { projectId, projects, recent, refused, limit = SUGGESTIONS } = input;
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    const dir = raw?.trim().replace(/(.)\/+$/, '$1');
    if (!dir || !dir.startsWith('/') || WORKING_DATA.test(dir) || refused?.has(dir) || out.includes(dir)) return;
    out.push(dir);
  };
  add(projects.find((x) => x.id === projectId)?.defaultDirectory);
  for (const chat of recent) if ((chat.projectId ?? 'general') === projectId) add(chat.projectDirectory);
  for (const chat of recent) add(chat.projectDirectory);
  for (const project of visibleProjects(projects)) add(project.defaultDirectory);
  return out.slice(0, limit);
}

/** Whether the server refused the session because of `directory` (a 400 naming it). */
export function refusesDirectory(err: unknown, directory: string): boolean {
  return !!directory && err instanceof ApiError && err.status === 400 && err.message.includes(directory);
}

export interface WorkflowParam {
  name: string;
  label?: string;
  type?: string;
  required?: boolean;
  default?: unknown;
}

const PERSONA_KEY = 'syndatis.mobile.personaId';
/** Personas that run inside the system (the ad-hoc workflow validator), never a chat's default. */
const INTERNAL_PERSONAS = new Set(['adhoc-workflow-runner']);

/**
 * The persona a new chat starts on: the last one the user started a chat
 * with, else the Orchestrator, else the first that is not internal. It used
 * to be the first in the list, which is the ad-hoc workflow validator.
 */
export function defaultPersonaId(personas: Array<{ id: string }>, remembered?: string | null): string {
  const ids = personas.map((p) => p.id);
  if (remembered && ids.includes(remembered)) return remembered;
  if (ids.includes('orchestrator')) return 'orchestrator';
  return ids.find((id) => !INTERNAL_PERSONAS.has(id)) ?? ids[0] ?? '';
}

function rememberedPersona(): string | null {
  try { return localStorage.getItem(PERSONA_KEY); } catch { return null; }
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
  const [directory, setDirectory] = useState('');
  // What the field was filled with, not typed: a project change replaces it.
  const filledDirectory = useRef('');
  const [recent, setRecent] = useState<RecentChatSummary[]>([]);
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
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
      getRecentChats(80).catch(() => [] as RecentChatSummary[]),
    ]).then(([projs, conns, defaultConn, ps, wfs, chats]) => {
      if (!alive) return;
      setProjects(projs);
      setRecent(chats);
      const scope = resolveScopeSelection(projs, askedScope.current ?? readRememberedScope());
      setProjectId(scope.projectId);
      setTaskId(scope.taskId);
      const initial = projs.find((x) => x.id === scope.projectId)?.defaultDirectory || readRememberedDirectory();
      filledDirectory.current = initial;
      // Unless the user typed one while the lists loaded.
      setDirectory((typed) => typed || initial);
      // A deactivated connection (out of credit, say) is not offered, nor started on as the default.
      const active = conns.filter((c) => isConnectionActive(c));
      setConnections(active);
      setConnectionId(active.find((c) => c.id === defaultConn)?.id ?? active[0]?.id ?? '');
      setPersonas(ps);
      setPersonaId(defaultPersonaId(ps, rememberedPersona()));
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
  const suggestions = useMemo(
    () => directorySuggestions({ projectId, projects, recent, refused }),
    [projectId, projects, recent, refused],
  );

  const chooseProject = (next: string) => {
    setProjectId(next);
    const project = projects.find((x) => x.id === next);
    setTaskId(visibleTasks(project)[0]?.id ?? defaultTaskId(next));
    // A directory the user typed stays; one filled in follows the project.
    if (!directory.trim() || directory === filledDirectory.current) {
      const filled = project?.defaultDirectory || readRememberedDirectory();
      filledDirectory.current = filled;
      setDirectory(filled);
    }
  };

  const start = async () => {
    setError(null);
    setBusy(true);
    const dir = directory.trim();
    let sentDirectory = '';
    try {
      let id: string;
      if (executor !== 'syndatis') {
        if (!dir) throw new Error('Enter the working directory on the server.');
        sentDirectory = dir;
        id = await createAgentSession({ type: 'coding', provider: executor, ...execution, access, projectDirectory: dir, projectId, taskId, title: title.trim() || undefined });
      } else if (mode === 'chat') {
        if (!connectionId) throw new Error('Pick a connection.');
        if (!personaId) throw new Error('Pick a persona.');
        if (!dir) throw new Error('Enter the project directory on the server.');
        sentDirectory = dir;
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
        try { localStorage.setItem(PERSONA_KEY, personaId); } catch { /* remembered only when storage allows */ }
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
      // Only what the server accepted is remembered for the next launch.
      rememberScope({ projectId, taskId });
      if (sentDirectory) rememberDirectory(sentDirectory);
      onCreated(id);
    } catch (err) {
      setError(errorText(err));
      if (refusesDirectory(err, sentDirectory)) {
        setRefused((prev) => new Set(prev).add(sentDirectory));
        if (readRememberedDirectory() === sentDirectory) rememberDirectory(null);
      }
    } finally {
      setBusy(false);
    }
  };

  const directoryField = (label: string, placeholder?: string) => (
    <div className={styles.field}>
      <label className={styles.label} htmlFor="mobile-directory">{label}</label>
      <input
        id="mobile-directory"
        className={styles.input}
        value={directory}
        onChange={(e) => setDirectory(e.target.value)}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={refused.has(directory.trim()) || undefined}
        data-testid="mobile-directory"
      />
      {suggestions.length > 0 && (
        <div className={projectsCss.suggestions} role="group" aria-label="Recent directories" data-testid="mobile-directory-suggestions">
          {suggestions.map((dir) => (
            <button
              key={dir}
              type="button"
              className={projectsCss.suggestion}
              aria-pressed={dir === directory.trim()}
              aria-label={dir}
              title={dir}
              onClick={() => setDirectory(dir)}
            >
              {shortPath(dir)}
            </button>
          ))}
        </div>
      )}
    </div>
  );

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
          <label className={styles.field}>
            <span className={styles.label}>Title (optional)</span>
            <input className={styles.input} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Project</span>
            <select
              className={styles.select}
              value={projectId}
              onChange={(e) => chooseProject(e.target.value)}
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
            {directoryField('Working directory on the server', '/home/me/project')}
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
              {directoryField('Project directory (on the server)', '/home/me/project')}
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
          {error && (
            <div className={styles.banner} role="alert" data-testid="mobile-launch-error">
              {error}
            </div>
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
