/**
 * AgentSessionLauncher - small wizard for creating a new agent session.
 *
 * Surfaces a type picker (chat | workflow | task) and the minimum
 * parameters required by each flavour. Hands the caller back a
 * sessionId via `onCreated` once the server confirms creation.
 *
 * Task mode is intentionally disabled — the server-side TaskSession
 * adapter is in flight and not yet wired end-to-end.
 */

import React, { useEffect, useState } from 'react';

import type {
  ConnectionConfig,
  McpServerConfig,
  NativePluginManifest,
  PersonaConfig,
  StateGraphConfig,
} from '../lib/api';
import {
  CreateSessionParams,
  createAgentSession,
  getConnections,
  getMcpServers,
  getNativePlugins,
  getPersona,
  getPersonaPrompt,
  getPersonas,
  getProjectRoot,
  listWorkflows,
  saveWorkflow,
  setProjectRoot,
} from '../lib/api';

import styles from './AgentSessionLauncher.module.css';
import DirectoryPicker from './DirectoryPicker';
import Select from './Select';
import WorkflowParamInput from './WorkflowParamInput';
import WorkflowToolsPicker, { buildWorkflowToolSpecs } from './WorkflowToolsPicker';

export type LauncherMode = 'chat' | 'workflow' | 'iterative';

export interface AgentSessionLauncherProps {
  initialMode?: LauncherMode;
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
  onCreated,
  onCancel,
  connectionsVersion = 0,
}) => {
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
   * `cpp-perf-optimization-workflow` get their `projectFolder` collected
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

  useEffect(() => {
    let alive = true;
    Promise.all([
      getConnections(),
      getPersonas(),
      getMcpServers(),
      getNativePlugins(),
      listWorkflows(),
      getProjectRoot().catch(() => null),
    ])
      .then(([cs, ps, ms, pl, ws, root]) => {
        if (!alive) return;
        setConnections(cs);
        setPersonas(ps);
        setMcpServers(ms);
        setNativePlugins(pl);
        setWorkflows(ws);
        if (cs.length > 0 && !connectionId) setConnectionId(cs[0].id);
        if (root) setProjectDirectory((prev) => prev || root);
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

  const toggleMcpServer = (name: string) => {
    setSelectedMcpServers((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const togglePlugin = (name: string) => {
    setSelectedPlugins((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleCreate = async () => {
    setError(null);
    setBusy(true);
    try {
      let params: CreateSessionParams;
      if (mode === 'chat') {
        if (!connectionId) {
          throw new Error('Please select a connection');
        }
        const projectDir = projectDirectory.trim();
        if (!projectDir) {
          throw new Error('Please choose a project directory for this chat');
        }

        // A chat is configured from EITHER a persona OR hand-picked fields.
        let resolvedPrompt: string | undefined;
        let mcp: string[] | undefined;
        let native: string[] | undefined;
        let workflowSpecs: ReturnType<typeof buildWorkflowToolSpecs>;

        if (chatConfigMode === 'persona') {
          if (!personaId) throw new Error('Please select a persona (or switch to Custom)');
          const persona = await getPersona(personaId);
          resolvedPrompt =
            persona.systemPrompt?.trim() ||
            (await getPersonaPrompt(personaId).catch(() => '')) ||
            undefined;
          mcp = persona.mcpServers && persona.mcpServers.length > 0 ? persona.mcpServers : undefined;
          native =
            persona.nativePlugins && persona.nativePlugins.length > 0
              ? persona.nativePlugins
              : undefined;
          workflowSpecs = persona.workflows ?? [];
        } else {
          resolvedPrompt = systemPrompt.trim() || undefined;
          mcp = selectedMcpServers.size > 0 ? Array.from(selectedMcpServers) : undefined;
          native = selectedPlugins.size > 0 ? Array.from(selectedPlugins) : undefined;
          workflowSpecs = buildWorkflowToolSpecs(chatWorkflowIds, chatWorkflowPins, workflows);
        }

        params = {
          type: 'chat',
          connectionId,
          ...(chatConfigMode === 'persona' ? { personaId } : {}),
          systemPrompt: resolvedPrompt,
          title: title.trim() || undefined,
          projectDirectory: projectDir,
          mcpServers: mcp,
          nativePlugins: native,
          workflows: workflowSpecs.length > 0 ? workflowSpecs : undefined,
        };
      } else if (mode === 'workflow' || mode === 'iterative') {
        if (!workflowId) {
          throw new Error('Please select a workflow');
        }
        const selectedWorkflow = workflows.find((w) => w.id === workflowId);
        const declared = selectedWorkflow?.config.inputParameters ?? [];
        const parsedParams: Record<string, unknown> = {};
        for (const decl of declared) {
          const raw = (workflowParamValues[decl.name] ?? '').trim();
          if (raw === '') {
            if (decl.required) {
              throw new Error(`Missing required workflow parameter: ${decl.label ?? decl.name}`);
            }
            if (decl.defaultValue !== undefined && decl.defaultValue !== null) {
              parsedParams[decl.name] = decl.defaultValue;
            }
            continue;
          }
          if (decl.type === 'number') {
            const num = Number(raw);
            if (!Number.isFinite(num)) {
              throw new Error(`Workflow parameter '${decl.name}' must be a number`);
            }
            parsedParams[decl.name] = num;
          } else if (decl.type === 'boolean') {
            parsedParams[decl.name] = raw === 'true';
          } else if (decl.type === 'object' || decl.type === 'array') {
            try {
              const parsed = JSON.parse(raw);
              parsedParams[decl.name] = parsed;
            } catch (err) {
              throw new Error(
                `Workflow parameter '${decl.name}' must be valid JSON (${decl.type}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else {
            parsedParams[decl.name] = raw;
          }
        }
        const isIterative = mode === 'iterative';
        params = {
          type: 'workflow',
          workflowId,
          title: title.trim() || undefined,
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
      } else {
        throw new Error('Task sessions are not yet supported.');
      }
      const sessionId = await createAgentSession(params);

      // Iterative: offer to save the first-run params as this workflow's
      // defaults when they differ from what's stored. Pause before
      // navigating so the user can choose.
      if (mode === 'iterative') {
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

  const typeOptionClass = (m: LauncherMode, disabled?: boolean) =>
    `${styles.typeOption} ${mode === m ? styles.selected : ''} ${disabled ? styles.disabled : ''}`;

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

      <div className={styles.typeRow}>
        <div className={typeOptionClass('chat')} onClick={() => setMode('chat')}>
          <span className={styles.typeLabel}>Chat</span>
          <span className={styles.typeHint}>Free-form conversation</span>
        </div>
        <div className={typeOptionClass('workflow')} onClick={() => setMode('workflow')}>
          <span className={styles.typeLabel}>Workflow</span>
          <span className={styles.typeHint}>Run a state machine</span>
        </div>
        <div className={typeOptionClass('iterative')} onClick={() => setMode('iterative')}>
          <span className={styles.typeLabel}>Iterative</span>
          <span className={styles.typeHint}>Chat-driven workflow with memory</span>
        </div>
      </div>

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

      {(mode === 'chat' || mode === 'workflow') && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="connection-picker">
            Connection
            {mode === 'workflow' && <span className={styles.typeHint}> (optional — workflow uses the server default when blank)</span>}
          </label>
          <Select
            id="connection-picker"
            value={connectionId}
            onChange={setConnectionId}
            placeholder={connections.length === 0 ? 'No connections found' : 'Select a connection'}
            emptyLabel="No connections found"
            options={[
              ...(mode === 'workflow'
                ? [{ value: '', label: '— server default —' }]
                : []),
              ...connections.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.provider}/${c.model})`,
              })),
            ]}
          />
        </div>
      )}

      {mode === 'chat' && (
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
              attached workflow tools are scoped to it.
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

      {(mode === 'workflow' || mode === 'iterative') && (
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
            const selected = workflows.find((w) => w.id === workflowId);
            const declared = selected?.config.inputParameters ?? [];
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
                    {p.required ? ' *' : ''}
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
