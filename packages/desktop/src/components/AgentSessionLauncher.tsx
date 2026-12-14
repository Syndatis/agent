/**
 * AgentSessionLauncher - small wizard for creating a new agent session.
 *
 * Surfaces a type picker (chat | workflow | iterative workflow) and the
 * minimum parameters required by each flavour. Hands the caller back a
 * sessionId via `onCreated` once the server confirms creation.
 *
 * Project/task and project DIRECTORY are two unrelated settings that this
 * form deliberately keeps apart: the directory says where the work happens,
 * the project says what body of work the session belongs to. Conflating them
 * is the easy mistake — several projects can live in one checkout.
 *
 */
import { isAgentProvider, isConnectionActive } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings, TaskExecutor } from '@syndatis-agent/session-view';
import React, { useEffect, useRef, useState } from 'react';

import { agentRuns, isAbsolutePath } from '../lib/agent-labels';
import type {
  ConnectionConfig,
  McpServerConfig,
  NativePluginManifest,
  PersonaConfig,
  ProjectWithTasks,
  StateGraphConfig,
  WorkspaceScope,
} from '../lib/api';
import {
  CreateSessionParams,
  createAgentSession,
  createProject,
  createTask,
  getConnections,
  getDefaultConnectionId,
  getMcpServers,
  getNativePlugins,
  getPersonas,
  getProjectRoot,
  listProjects,
  listWorkflows,
  saveWorkflow,
  setProjectRoot,
} from '../lib/api';
import { coerceWorkflowParams, declaredWorkflowParams, isParamRequired, missingWorkflowParams } from '../lib/workflow-params';
import {
  NEW_PROJECT_OPTION,
  NEW_TASK_OPTION,
  defaultTaskId,
  generalFallback,
  normalizeScopeName,
  readRememberedScope,
  rememberScope,
  resolveScopeSelection,
  scopeForProject,
  visibleProjects,
  visibleTasks,
} from '../lib/workspace-scope';

import styles from './AgentSessionLauncher.module.css';
import DirectoryPicker from './DirectoryPicker';
import ExecutionSelector from './ExecutionSelector';
import Select from './Select';
import WorkflowParamInput from './WorkflowParamInput';
import WorkflowToolsPicker, { buildWorkflowToolSpecs } from './WorkflowToolsPicker';

export type LauncherMode = 'chat' | 'workflow' | 'iterative';

export interface AgentSessionLauncherProps {
  initialMode?: LauncherMode;
  /**
   * When provided (a project/task "chat" button), the launcher opens filed
   * under this scope instead of the one remembered from the last launch.
   * Re-applied whenever it changes so repeated clicks re-scope a
   * still-mounted launcher.
   */
  initialScope?: WorkspaceScope;
  /**
   * The connection a new chat is to start on (a project overview's ">" next
   * to New chat). It is chosen ahead of the starred default when the launcher
   * opens; a connection the user picks here afterwards replaces it.
   */
  initialConnectionId?: string;
  onCreated: (sessionId: string) => void;
  onCancel?: () => void;
  /**
   * Bumped by the parent whenever the connection set may have changed
   * (e.g. the Connection Editor was closed). The launcher stays mounted
   * behind that modal, so without this it would keep showing a stale
   * connection list until a full reload. Any change re-loads the config.
   */
  connectionsVersion?: number;
}

const AgentSessionLauncher: React.FC<AgentSessionLauncherProps> = ({
  initialMode = 'chat',
  initialScope,
  initialConnectionId,
  onCreated,
  onCancel,
  connectionsVersion = 0,
}) => {
  const [executor, setExecutor] = useState<TaskExecutor>('syndatis');
  const [settings, setSettings] = useState<ExecutionSettings>({});
  const [access, setAccess] = useState<'read-only' | 'workspace-write'>('read-only');
  const [mode, setMode] = useState<LauncherMode>(initialMode);
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [personas, setPersonas] = useState<PersonaConfig[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [nativePlugins, setNativePlugins] = useState<NativePluginManifest[]>([]);
  const [connectionId, setConnectionId] = useState<string>('');
  const [personaId, setPersonaId] = useState<string>('');
  const [selectedMcpServers, setSelectedMcpServers] = useState<Set<string>>(new Set());
  const [selectedPlugins, setSelectedPlugins] = useState<Set<string>>(new Set());
  const [title, setTitle] = useState<string>('');
  const [systemPrompt, setSystemPrompt] = useState<string>('');
  /**
   * The project directory a chat operates within. Pre-filled from the
   * global PROJECT_ROOT default; required before a chat can start so
   * file/shell tools and any attached workflow tools have a scoped cwd.
   */
  const [projectDirectory, setProjectDirectory] = useState<string>('');
  /**
   * The last directory the launcher filled in itself, and the global default it
   * falls back to. A directory the user typed stays when the project changes;
   * one filled in follows the project.
   */
  const filledDirectory = useRef('');
  const globalRoot = useRef('');
  /**
   * The body of work the session is filed under. Independent of
   * `projectDirectory` above — several projects can share a checkout — and
   * remembered across launches because a user works on one thing for days.
   */
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [scope, setScope] = useState<WorkspaceScope>(() =>
    resolveScopeSelection([], initialScope ?? readRememberedScope()),
  );
  /** Registry ids of workflows the user chose to expose as chat tools. */
  const [chatWorkflowIds, setChatWorkflowIds] = useState<Set<string>>(new Set());
  /**
   * Pinned default param values per attached workflow, keyed
   * workflowId → paramName → raw string value. `projectDirectory`-typed
   * params are omitted here (auto-filled from the chat's directory).
   */
  const [chatWorkflowPins, setChatWorkflowPins] = useState<Record<string, Record<string, string>>>(
    {},
  );
  /**
   * A chat's config comes from EITHER a persona (its prompt + tools) OR a
   * hand-picked prompt + tools — not both. `'custom'` shows the manual fields.
   */
  const [chatConfigMode, setChatConfigMode] = useState<'persona' | 'custom'>('custom');
  const [workflows, setWorkflows] = useState<Array<{ id: string; config: StateGraphConfig }>>([]);
  const [workflowId, setWorkflowId] = useState<string>('');
  /**
   * Per-parameter values entered for the currently-selected workflow's
   * declared `inputParameters`. Reset whenever the workflow changes. The
   * CLI runner does the same prompting from the same declarations; the
   * launcher mirrors that contract so workflows like
   * `research-council` get their `projectFolder` collected
   * before the state machine starts.
   */
  const [workflowParamValues, setWorkflowParamValues] = useState<Record<string, string>>({});
  /**
   * Runtime-only toggle: when on, the server wraps every tool exposed
   * to the LLM in an obligatory `wfDescription` parameter. The LLM's
   * natural-language description of each action then replaces the raw
   * tool name in the execution log. Off by default.
   */
  const [descriptiveMode, setDescriptiveMode] = useState<boolean>(false);
  /**
   * Opt-in transcript logging: the server appends every instrumentation
   * event of the run (prompts, replies, tool calls/results, state
   * transitions) to ~/.synagent/logs/<executionId>/transcript.jsonl. Off by default.
   */
  const [logToFile, setLogToFile] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * After creating an iterative session, if the first-run params differ from
   * the workflow's saved defaults, we pause here to ask whether to persist
   * them as the new defaults before navigating into the session.
   */
  const [pendingDefaults, setPendingDefaults] = useState<{
    sessionId: string;
    workflowId: string;
    config: StateGraphConfig;
    params: Record<string, unknown>;
  } | null>(null);
  /** The configuration has loaded once: a reload (a connection edited) keeps what the user chose. */
  const loadedOnce = useRef(false);

  // The sidebar can ask a launcher that is already open for another mode.
  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    let alive = true;
    Promise.all([
      getConnections(),
      getPersonas(),
      getMcpServers(),
      getNativePlugins(),
      listWorkflows(),
      getProjectRoot().catch(() => null),
      // A server too old to know about projects must not stop a session being
      // created: it files everything under General anyway.
      listProjects().catch(() => [generalFallback()]),
      // The starred connection is the one a new session starts on.
      Promise.resolve().then(() => getDefaultConnectionId()).catch(() => null),
    ])
      .then(([cs, ps, ms, pl, ws, root, projs, starred]) => {
        if (!alive) return;
        // A deactivated connection (out of credit, say) is not offered.
        const active = cs.filter((c) => isConnectionActive(c));
        setConnections(active);
        setPersonas(ps);
        setMcpServers(ms);
        setNativePlugins(pl);
        setWorkflows(ws);
        setProjects(projs);
        const reload = loadedOnce.current;
        loadedOnce.current = true;
        // The project and task the user picked survive a reload, if they still exist.
        setScope((current) => resolveScopeSelection(projs, reload ? current : initialScope ?? readRememberedScope()));
        // The connection the caller asked for, else the starred connection
        // (a starred agent connection makes a new chat run that agent).
        // After a reload the chosen connection stays, unless it was
        // deactivated or removed meanwhile.
        const keep = reload ? !connectionId || active.some((c) => c.id === connectionId) : !!connectionId;
        const first = keep ? undefined
          : active.find((c) => c.id === initialConnectionId) ?? active.find((c) => c.id === starred) ?? active[0] ?? (reload ? undefined : cs[0]);
        if (first) {
          setConnectionId(first.id);
          setExecutor(isAgentProvider(first.provider) ? first.provider : 'syndatis');
        } else if (!keep) {
          setConnectionId('');
        }
        const preset = first && isAgentProvider(first.provider) ? first.metadata?.directory : undefined;
        globalRoot.current = root ?? '';
        // The project the launcher opens on supplies its directory, ahead of a CLI connection's and the global default.
        const opened = resolveScopeSelection(projs, initialScope ?? readRememberedScope());
        const initialDirectory = projs.find((p) => p.id === opened.projectId)?.defaultDirectory || preset || root || '';
        if (initialDirectory) {
          setProjectDirectory((prev) => {
            if (prev) return prev;
            filledDirectory.current = initialDirectory;
            return initialDirectory;
          });
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : 'Failed to load configuration');
      });
    return () => {
      alive = false;
    };
    // Re-run when the parent signals a connection change so a freshly
    // added connection appears without a full app reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionsVersion]);

  // A project/task "chat" button can re-target a launcher that is already
  // mounted; resolve the requested scope against whatever projects we hold.
  useEffect(() => {
    if (!initialScope) return;
    const next = resolveScopeSelection(projects, initialScope);
    setScope(next);
    followProject(projects.find((p) => p.id === next.projectId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialScope]);

  /**
   * Point the working directory at a project's own, else the global default,
   * unless the user chose one by hand. A project with neither leaves it be.
   */
  const followProject = (project: ProjectWithTasks | undefined) => {
    if (projectDirectory.trim() && projectDirectory !== filledDirectory.current) return;
    const next = project?.defaultDirectory || globalRoot.current;
    if (!next) return;
    filledDirectory.current = next;
    setProjectDirectory(next);
  };

  /** The chosen connection when it is an agent connection of the chosen executor. */
  const agentConnection = connections.find(
    (c) => c.id === connectionId && isAgentProvider(c.provider) && c.provider === executor,
  );

  /**
   * Executor and connection are one choice seen twice, so each follows the
   * other: a CLI connection switches the executor to its CLI, a text
   * connection switches it back, and an executor the connection does not
   * belong to drops the connection.
   */
  const lastTextConnection = useRef<string>('');
  const chooseConnection = (id: string) => {
    const previous = connections.find((c) => c.id === connectionId);
    if (previous && !isAgentProvider(previous.provider)) lastTextConnection.current = previous.id;
    setConnectionId(id);
    const chosen = connections.find((c) => c.id === id);
    if (!chosen) return;
    if (isAgentProvider(chosen.provider)) {
      setExecutor(chosen.provider);
      setMode('chat');
      if (chosen.metadata?.directory) {
        // Counts as filled in: picking a project afterwards moves the directory again.
        filledDirectory.current = chosen.metadata.directory;
        setProjectDirectory(chosen.metadata.directory);
      }
    } else {
      setExecutor('syndatis');
    }
  };

  const chooseExecutor = (value: TaskExecutor) => {
    setExecutor(value);
    setMode('chat');
    const current = connections.find((c) => c.id === connectionId);
    if (value === 'syndatis') {
      // Back to the text connection it had, never a CLI one or none.
      if (!current || isAgentProvider(current.provider)) {
        const text = connections.filter((c) => !isAgentProvider(c.provider));
        setConnectionId((text.find((c) => c.id === lastTextConnection.current) ?? text[0])?.id ?? '');
      }
    } else if (current?.provider !== value) {
      if (current && !isAgentProvider(current.provider)) lastTextConnection.current = current.id;
      // No connection: a one-off session of that CLI, as before connections existed for it.
      setConnectionId('');
    }
  };

  const toggleMcpServer = (name: string) => {
    setSelectedMcpServers((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  /**
   * Workflow and Iterative list different workflows: one picked under the
   * other tab, with the values typed for it, does not carry over.
   */
  const chooseMode = (next: LauncherMode) => {
    setMode(next);
    if (next === 'chat' || !workflowId) return;
    const picked = workflows.find((w) => w.id === workflowId);
    if (picked && (picked.config.iterative === true) === (next === 'iterative')) return;
    setWorkflowId('');
    setWorkflowParamValues({});
  };

  const togglePlugin = (name: string) => {
    setSelectedPlugins((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  /**
   * Ask for a name for an inline "New project…" / "New task…". Tauri's
   * Android webview does not implement `prompt()` at all and returns
   * undefined, which would otherwise read as a silent cancel — say so
   * instead of doing nothing.
   */
  const askForName = (question: string): string | null => {
    if (typeof window === 'undefined' || typeof window.prompt !== 'function') {
      setError('This webview cannot prompt for a name — create the project from the sidebar.');
      return null;
    }
    return normalizeScopeName(window.prompt(question));
  };

  const chooseProject = async (value: string) => {
    if (value !== NEW_PROJECT_OPTION) {
      // Task ids are project-scoped, so a task chosen under the old project
      // cannot survive the switch: land on the new project's Default.
      setScope({ projectId: value, taskId: defaultTaskId(value) });
      followProject(projects.find((p) => p.id === value));
      return;
    }
    const name = askForName('Name the new project');
    if (!name) return;
    try {
      const created = await createProject(name);
      setProjects((prev) => [...prev.filter((p) => p.id !== created.id), created]);
      setScope(scopeForProject(created));
      followProject(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create the project');
    }
  };

  const chooseTask = async (value: string) => {
    if (value !== NEW_TASK_OPTION) {
      setScope((prev) => ({ ...prev, taskId: value }));
      return;
    }
    const name = askForName('Name the new task');
    if (!name) return;
    try {
      const created = await createTask(scope.projectId, name);
      setProjects((prev) =>
        prev.map((p) =>
          p.id === created.projectId ? { ...p, tasks: [...(p.tasks ?? []), created] } : p,
        ),
      );
      setScope({ projectId: created.projectId, taskId: created.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create the task');
    }
  };

  const handleCreate = async () => {
    setError(null);
    setBusy(true);
    try {
      let params: CreateSessionParams;
      if (agentConnection) {
        // A chat on a CLI connection: the chat path records the connection,
        // and the server runs its CLI with the connection's model and effort
        // unless this launch picked others.
        const directory = projectDirectory.trim();
        if (directory && !isAbsolutePath(directory)) throw new Error('The working directory must be an absolute path');
        params = {
          type: 'chat',
          connectionId: agentConnection.id,
          ...(settings.model ? { model: settings.model } : {}),
          ...(settings.effort ? { effort: settings.effort } : {}),
          ...(directory ? { projectDirectory: directory } : {}),
          title: title.trim() || undefined,
          projectId: scope.projectId,
          taskId: scope.taskId,
        };
      } else if (executor !== 'syndatis') {
        if (!projectDirectory.trim()) throw new Error('Please choose a working directory');
        params = { type: 'coding', provider: executor, ...settings, access, projectDirectory: projectDirectory.trim(), ...scope, title: title.trim() || undefined };
      } else if (mode === 'chat') {
        if (!connectionId) {
          throw new Error('Please select a connection');
        }
        const projectDir = projectDirectory.trim();
        if (!projectDir) {
          throw new Error('Please choose a project directory for this chat');
        }

        const chat = {
          type: 'chat' as const,
          ...settings,
          connectionId,
          title: title.trim() || undefined,
          projectDirectory: projectDir,
          projectId: scope.projectId,
          taskId: scope.taskId,
        };
        // A chat is configured from EITHER a persona OR hand-picked fields.
        if (chatConfigMode === 'persona') {
          if (!personaId) throw new Error('Please select a persona (or switch to Custom)');
          // The server fills in the persona's prompt, MCP servers, plugins and workflows.
          params = { ...chat, personaId };
        } else {
          const workflowSpecs = buildWorkflowToolSpecs(chatWorkflowIds, chatWorkflowPins, workflows);
          params = {
            ...chat,
            systemPrompt: systemPrompt.trim() || undefined,
            mcpServers: selectedMcpServers.size > 0 ? Array.from(selectedMcpServers) : undefined,
            nativePlugins: selectedPlugins.size > 0 ? Array.from(selectedPlugins) : undefined,
            workflows: workflowSpecs.length > 0 ? workflowSpecs : undefined,
          };
        }
      } else {
        if (!workflowId) {
          throw new Error('Please select a workflow');
        }
        const selectedWorkflow = workflows.find((w) => w.id === workflowId);
        const declared = declaredWorkflowParams(selectedWorkflow?.config);
        const missing = missingWorkflowParams(declared, workflowParamValues);
        if (missing.length > 0) {
          throw new Error(`Missing required workflow parameter: ${missing[0].label ?? missing[0].name}`);
        }
        const parsedParams = coerceWorkflowParams(declared, workflowParamValues);
        const isIterative = mode === 'iterative';
        params = {
          type: 'workflow',
          ...settings,
          workflowId,
          title: title.trim() || undefined,
          projectId: scope.projectId,
          taskId: scope.taskId,
          // Connection override is optional — when the user doesn't pick
          // one, the server falls back to its bootstrap connection.
          ...(connectionId ? { connectionId } : {}),
          ...(Object.keys(parsedParams).length > 0 ? { params: parsedParams } : {}),
          // Iterative sessions default descriptive mode on and are driven
          // from the chat composer (each message = one iteration).
          ...(isIterative || descriptiveMode ? { descriptiveMode: true } : {}),
          ...(isIterative ? { iterative: true } : {}),
          ...(logToFile ? { logToFile: true } : {}),
        };
      }
      const sessionId = await createAgentSession(params);
      // Only after the server accepted it: remembering a scope that failed
      // would greet the next launch with the choice that just did not work.
      rememberScope(scope);

      // Iterative: offer to save the first-run params as this workflow's
      // defaults when they differ from what's stored. Pause before
      // navigating so the user can choose.
      if (executor === 'syndatis' && mode === 'iterative') {
        const selectedWorkflow = workflows.find((w) => w.id === workflowId);
        const enteredParams = (params as { params?: Record<string, unknown> }).params ?? {};
        const currentDefaults = selectedWorkflow?.config.defaultParams ?? {};
        if (
          selectedWorkflow &&
          Object.keys(enteredParams).length > 0 &&
          JSON.stringify(enteredParams) !== JSON.stringify(currentDefaults)
        ) {
          setPendingDefaults({
            sessionId,
            workflowId,
            config: selectedWorkflow.config,
            params: enteredParams,
          });
          setBusy(false);
          return;
        }
      }

      onCreated(sessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Resolve the "save these as defaults?" prompt shown after creating an
   * iterative session. Persists defaultParams onto the workflow config when
   * the user accepts, then navigates into the session either way.
   */
  const resolvePendingDefaults = async (save: boolean) => {
    const pd = pendingDefaults;
    if (!pd) return;
    if (save) {
      try {
        await saveWorkflow(pd.workflowId, { ...pd.config, defaultParams: pd.params });
      } catch {
        // Non-fatal: the session already exists; just skip persisting.
      }
    }
    setPendingDefaults(null);
    onCreated(pd.sessionId);
  };

  const typeOptionClass = (m: LauncherMode) => `${styles.typeOption} ${mode === m ? styles.selected : ''}`;

  // Post-creation prompt: offer to persist the first-run params as defaults.
  if (pendingDefaults) {
    return (
      <div className={styles.container}>
        <h2 className={styles.title}>Save as defaults?</h2>
        <p className={styles.typeHint}>
          Save these values as the defaults for{' '}
          <strong>{pendingDefaults.config.name}</strong> so they are pre-filled next time?
        </p>
        <div className={styles.field}>
          {Object.entries(pendingDefaults.params).map(([k, v]) => (
            <div key={k} className={styles.typeHint}>
              <strong>{k}</strong>: {typeof v === 'string' ? v : JSON.stringify(v)}
            </div>
          ))}
        </div>
        <div className={styles.actions}>
          <button
            className={styles.buttonSecondary}
            onClick={() => resolvePendingDefaults(false)}
          >
            Don&apos;t save
          </button>
          <button
            className={styles.buttonPrimary}
            onClick={() => resolvePendingDefaults(true)}
          >
            Save defaults
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <h2 className={styles.title}>New agent session</h2>

      <ExecutionSelector executor={executor} onExecutorChange={chooseExecutor} settings={settings} onChange={setSettings} connections={connections} connectionId={connectionId} onConnectionChange={chooseConnection} disabled={busy} />
      {executor === 'syndatis' && <div className={styles.typeRow}>
        <div className={typeOptionClass('chat')} onClick={() => chooseMode('chat')}>
          <span className={styles.typeLabel}>Chat</span>
          <span className={styles.typeHint}>Free-form conversation</span>
        </div>
        <div className={typeOptionClass('workflow')} onClick={() => chooseMode('workflow')}>
          <span className={styles.typeLabel}>Workflow</span>
          <span className={styles.typeHint}>Run a state machine</span>
        </div>
        <div className={typeOptionClass('iterative')} onClick={() => chooseMode('iterative')}>
          <span className={styles.typeLabel}>Iterative</span>
          <span className={styles.typeHint}>Chat-driven workflow with memory</span>
        </div>
      </div>}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="session-title">
          Title (optional)
        </label>
        <input
          id="session-title"
          className={styles.fieldInput}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="My session"
        />
      </div>

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="project-picker">
          Project
        </label>
        <Select
          id="project-picker"
          value={scope.projectId}
          onChange={(v) => void chooseProject(v)}
          options={[
            ...visibleProjects(projects).map((p) => ({ value: p.id, label: p.name })),
            { value: NEW_PROJECT_OPTION, label: 'New project…' },
          ]}
        />
        <span className={styles.typeHint}>
          The body of work this session belongs to. A project is not a folder — the
          project directory is a separate setting, and several projects can share one
          checkout.
        </span>
      </div>

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="task-picker">
          Task
        </label>
        <Select
          id="task-picker"
          value={scope.taskId}
          onChange={(v) => void chooseTask(v)}
          options={[
            ...visibleTasks(projects.find((p) => p.id === scope.projectId)).map((t) => ({
              value: t.id,
              label: t.name,
            })),
            { value: NEW_TASK_OPTION, label: 'New task…' },
          ]}
        />
        <span className={styles.typeHint}>
          A subject inside the project that spans more than one session — a pull
          request, a feature, a research question.
        </span>
      </div>

      {executor === 'syndatis' && mode === 'chat' && (
        <>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="chat-project-dir">
              Project directory *
            </label>
            <DirectoryPicker
              id="chat-project-dir"
              value={projectDirectory}
              onChange={setProjectDirectory}
              placeholder="/path/to/project"
            />
            <span className={styles.typeHint}>
              The chat operates within this directory — file/shell tools and any
              attached workflow tools are scoped to it. This is where the work
              happens, not which project it belongs to; that is the Project above.
              {projectDirectory.trim() && (
                <>
                  {' '}
                  <button
                    type="button"
                    className={styles.linkButton}
                    onClick={() => {
                      void setProjectRoot(projectDirectory.trim());
                    }}
                    title="Remember this as the default project directory for new chats"
                  >
                    Set as default
                  </button>
                </>
              )}
            </span>
          </div>

          {personas.length > 0 && (
            <div className={styles.field}>
              <span className={styles.fieldLabel}>Configuration</span>
              <Select
                value={chatConfigMode}
                onChange={(v) => setChatConfigMode(v as 'persona' | 'custom')}
                options={[
                  { value: 'custom', label: 'Custom — pick a system prompt & tools' },
                  { value: 'persona', label: 'Persona — use a saved persona' },
                ]}
              />
            </div>
          )}

          {chatConfigMode === 'persona' && personas.length > 0 ? (
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="persona-picker">
                Persona *
              </label>
              <Select
                id="persona-picker"
                value={personaId}
                onChange={setPersonaId}
                placeholder="— select a persona —"
                options={[
                  { value: '', label: '— select a persona —' },
                  ...personas.map((p) => ({ value: p.id, label: p.name })),
                ]}
              />
              <span className={styles.typeHint}>
                The chat uses this persona&apos;s system prompt and tools (MCP servers,
                native plugins, and workflow tools).
              </span>
            </div>
          ) : (
          <>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="system-prompt">
              System prompt (optional)
            </label>
            <textarea
              id="system-prompt"
              className={styles.fieldTextarea}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="Leave blank to use the persona's prompt (or none)."
            />
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>MCP servers (optional)</span>
            {mcpServers.length === 0 ? (
              <span className={styles.typeHint}>
                None configured. Add one via the MCP Server Editor.
              </span>
            ) : (
              <div className={styles.mcpList}>
                {mcpServers.map((m) => (
                  <label key={m.name} className={styles.mcpRow}>
                    <input
                      type="checkbox"
                      checked={selectedMcpServers.has(m.name)}
                      onChange={() => toggleMcpServer(m.name)}
                    />
                    <span>{m.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>Native plugins (optional)</span>
            {nativePlugins.length === 0 ? (
              <span className={styles.typeHint}>No native plugins available.</span>
            ) : (
              <div className={styles.mcpList}>
                {nativePlugins.map((p) => (
                  <label
                    key={p.name}
                    className={styles.mcpRow}
                    title={p.description ?? p.tools.map((t) => t.name).join(', ')}
                  >
                    <input
                      type="checkbox"
                      checked={selectedPlugins.has(p.name)}
                      onChange={() => togglePlugin(p.name)}
                    />
                    <span>
                      {p.name}
                      {p.version ? ` v${p.version}` : ''}
                      {p.tools.length > 0 ? ` — ${p.tools.map((t) => t.name).join(', ')}` : ''}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>Workflow tools (optional)</span>
            <WorkflowToolsPicker
              workflows={workflows}
              connections={connections}
              selectedIds={chatWorkflowIds}
              onToggle={(id) =>
                setChatWorkflowIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
              pins={chatWorkflowPins}
              onSetPin={(wf, name, value) =>
                setChatWorkflowPins((prev) => ({
                  ...prev,
                  [wf]: { ...(prev[wf] ?? {}), [name]: value },
                }))
              }
              onUnsetPin={(wf, name) =>
                setChatWorkflowPins((prev) => {
                  const next = { ...(prev[wf] ?? {}) };
                  delete next[name];
                  return { ...prev, [wf]: next };
                })
              }
            />
          </div>
          </>
          )}
        </>
      )}

      {executor === 'syndatis' && (mode === 'workflow' || mode === 'iterative') && (
        <>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="workflow-picker">
              {mode === 'iterative' ? 'Iterative workflow' : 'Workflow'}
            </label>
            <Select
              id="workflow-picker"
              value={workflowId}
              onChange={(v) => {
                setWorkflowId(v);
                // Seed the form with saved defaults (defaultParams), falling
                // back to each declared param's defaultValue, so simple
                // workflows can be launched with one click. Reset on switch.
                const wf = workflows.find((w) => w.id === v);
                const saved = wf?.config.defaultParams ?? {};
                const seed: Record<string, string> = {};
                for (const p of wf?.config.inputParameters ?? []) {
                  const source = saved[p.name] !== undefined ? saved[p.name] : p.defaultValue;
                  if (source !== undefined && source !== null) {
                    seed[p.name] =
                      typeof source === 'string'
                        ? source
                        : typeof source === 'number' || typeof source === 'boolean'
                          ? String(source)
                          : JSON.stringify(source, null, 2);
                  }
                }
                setWorkflowParamValues(seed);
              }}
              placeholder={workflows.length === 0 ? 'No workflows found' : 'Select a workflow'}
              emptyLabel="No workflows found"
              options={workflows
                .filter((w) =>
                  mode === 'iterative' ? w.config.iterative === true : !w.config.iterative,
                )
                .map((w) => ({
                  value: w.id,
                  label: `${w.config.name} (${w.id})`,
                }))}
            />
            <span className={styles.typeHint}>
              {mode === 'iterative'
                ? 'Iterative workflows run in chat: enter a request each turn; findings persist across turns.'
                : 'Workflows are managed via the Workflow Editor. Saved drafts appear here.'}
            </span>
          </div>
          {workflowId && (() => {
            const declared = declaredWorkflowParams(workflows.find((w) => w.id === workflowId)?.config);
            if (declared.length === 0) {
              return (
                <div className={styles.typeHint}>
                  This workflow declares no input parameters; it will start with an empty state.
                </div>
              );
            }
            return declared.map((p) => {
              const value = workflowParamValues[p.name] ?? '';
              const setValue = (v: string) =>
                setWorkflowParamValues((prev) => ({ ...prev, [p.name]: v }));
              return (
                <div key={p.name} className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor={`wf-param-${p.name}`}>
                    {p.label ?? p.name}
                    {isParamRequired(p) ? ' *' : ''}
                  </label>
                  <WorkflowParamInput
                    id={`wf-param-${p.name}`}
                    param={p}
                    value={value}
                    onChange={setValue}
                    connections={connections}
                  />
                  {p.description && (
                    <span className={styles.typeHint}>{p.description}</span>
                  )}
                </div>
              );
            });
          })()}
          {mode === 'iterative' ? (
            <div className={styles.field}>
              <span className={styles.typeHint}>
                Descriptive mode is on by default for iterative workflows — each
                tool call is described in plain English in the execution log.
              </span>
            </div>
          ) : (
            <div className={styles.field}>
              <label className={styles.fieldLabel}>
                <input
                  type="checkbox"
                  checked={descriptiveMode}
                  onChange={(e) => setDescriptiveMode(e.target.checked)}
                  style={{ marginRight: 6 }}
                />
                Descriptive mode
              </label>
              <span className={styles.typeHint}>
                Force the LLM to describe every tool call in plain English. The
                description replaces the raw tool name in the execution log.
              </span>
            </div>
          )}
          <div className={styles.field}>
            <label className={styles.fieldLabel}>
              <input
                type="checkbox"
                checked={logToFile}
                onChange={(e) => setLogToFile(e.target.checked)}
                style={{ marginRight: 6 }}
              />
              Log full transcript to file
            </label>
            <span className={styles.typeHint}>
              Append every prompt, reply, tool call and state transition of
              this run to ~/.synagent/logs/&lt;executionId&gt;/transcript.jsonl (survives
              resume; streaming token deltas excluded).
            </span>
          </div>
        </>
      )}

      {agentConnection && <>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="agent-project-dir">Working directory on server (optional)</label>
          <DirectoryPicker id="agent-project-dir" value={projectDirectory} onChange={setProjectDirectory} placeholder="Empty: the connection's or the project's directory" />
          <span className={styles.typeHint}>
            Left empty, the chat works in {agentConnection.metadata?.directory ? `the connection's directory (${agentConnection.metadata.directory})` : "the project's default directory"}.
          </span>
        </div>
        <p className={styles.typeHint}>
          This chat runs {agentRuns(agentConnection.provider)}, which brings its own tools, so there is no persona,
          MCP server, plugin or workflow to pick. It {agentConnection.metadata?.access === 'read-only' ? 'is read-only' : 'may change files in its working directory'};
          that is set on the connection. Shared knowledge is connected automatically.
        </p>
      </>}
      {executor !== 'syndatis' && !agentConnection && <>
        <div className={styles.field}><label className={styles.fieldLabel} htmlFor="coding-project-dir">Working directory on server</label><DirectoryPicker id="coding-project-dir" value={projectDirectory} onChange={setProjectDirectory} /></div>
        <div className={styles.field}><label className={styles.fieldLabel} htmlFor="coding-access">Access</label><select id="coding-access" className={styles.fieldInput} value={access} onChange={(e) => setAccess(e.target.value as typeof access)}><option value="read-only">Read only</option><option value="workspace-write">Allow workspace changes</option></select></div>
        <p className={styles.typeHint}>Shared knowledge is connected automatically. Describe the assignment in the conversation after creating the session.</p>
      </>}
      {error && <div className={styles.errorBanner}>{error}</div>}

      <div className={styles.actions}>
        {onCancel && (
          <button className={styles.buttonSecondary} onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
        <button
          className={styles.buttonPrimary}
          onClick={handleCreate}
          disabled={busy}
        >
          {busy ? 'Creating…' : 'Create session'}
        </button>
      </div>
    </div>
  );
};

export default AgentSessionLauncher;
