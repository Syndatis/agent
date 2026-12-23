import { isConnectionActive, isTextConnection, usableTextConnections } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings } from '@syndatis-agent/session-view';
import React, { useEffect, useState } from 'react';

import { agentName } from '../lib/agent-labels';
import { getConnections, getSelfImprovementInfo, listProjects, startSelfImprovement, type ConnectionConfig, type ProjectWithTasks, type SelfImprovementRequest } from '../lib/api';
import { GENERAL_PROJECT_ID } from '../lib/workspace-scope';

import panel from './DiskSpacePanel.module.css';
import ExecutionSelector from './ExecutionSelector';
import ModalBackdrop from './ModalBackdrop';
import type { PanelVariant } from './PanelFrame';
import styles from './SelfImprovementForm.module.css';

export const MAX_WORKERS = 2;

export function improvementFormError(input: SelfImprovementRequest): string | undefined {
  if (input.mode === 'targeted' && !input.goals?.trim()) return 'Targeted mode requires improvement goals.';
  if (!input.connectionId) return 'Choose a native connection.';
  if (!input.projectId || !input.taskId) return 'Choose a project and task.';
  if ((input.workers?.length ?? 0) > MAX_WORKERS) return `Choose at most ${MAX_WORKERS} workers.`;
  if (input.workers?.some((worker) => !worker.connectionId)) return 'Choose a connection for every worker.';
  return undefined;
}

/**
 * The connections that can implement the plan: active native text connections
 * and Claude Code or Codex ones. Antigravity and Mistral Agents are not workers,
 * and a speech or inactive connection cannot run a stage.
 */
export function improvementWorkerConnections<T extends Pick<ConnectionConfig, 'provider' | 'active'>>(connections: readonly T[]): T[] {
  return connections.filter((c) => isConnectionActive(c) && (isTextConnection(c) || c.provider === 'claude-code' || c.provider === 'codex'));
}

/** The two worker slots as the request carries them: a slot without a connection, and any slot after it, is left out. */
export function improvementWorkers(
  connections: readonly ConnectionConfig[],
  choices: ReadonlyArray<{ connectionId: string; settings: ExecutionSettings }>,
): NonNullable<SelfImprovementRequest['workers']> {
  const workers: NonNullable<SelfImprovementRequest['workers']> = [];
  for (const { connectionId, settings } of choices) {
    if (!connectionId) break;
    const coding = isCodingWorker(connections.find((c) => c.id === connectionId));
    workers.push({ connectionId, ...(coding ? settings : {}) });
  }
  return workers;
}

/** A Claude Code or Codex connection: its worker takes a model and effort of its own. */
function isCodingWorker(connection: Pick<ConnectionConfig, 'provider'> | undefined): connection is { provider: 'claude-code' | 'codex' } {
  return connection?.provider === 'claude-code' || connection?.provider === 'codex';
}

const samePath = (a: string | undefined, b: string): boolean =>
  !!a && a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** The project the run is filed under at first: the one tied to the repository it improves, else General. */
export function defaultImprovementProject(projects: ProjectWithTasks[], directory: string): ProjectWithTasks | undefined {
  return projects.find((row) => samePath(row.defaultDirectory, directory))
    ?? projects.find((row) => row.id === GENERAL_PROJECT_ID)
    ?? projects[0];
}

export default function SelfImprovementForm({ onCreated, onClose, variant }: { onCreated: (id: string) => void; onClose: () => void; variant?: PanelVariant }) {
  const [mode, setMode] = useState<'general' | 'targeted'>('general');
  const [goals, setGoals] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [directory, setDirectory] = useState('');
  const [allConnections, setAllConnections] = useState<ConnectionConfig[]>([]);
  const [workers, setWorkers] = useState<Array<{ connectionId: string; settings: ExecutionSettings }>>(
    () => Array.from({ length: MAX_WORKERS }, () => ({ connectionId: '', settings: {} })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    Promise.all([getConnections(), listProjects(), getSelfImprovementInfo()]).then(([all, registry, info]) => {
      if (!alive) return;
      setConnections(usableTextConnections(all));
      setAllConnections(improvementWorkerConnections(all));
      setProjects(registry);
      const project = defaultImprovementProject(registry, info.directory);
      setProjectId(project?.id ?? '');
      setTaskId(project?.tasks[0]?.id ?? '');
      setDirectory(info.directory);
    }).catch((err: unknown) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, []);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const chosen = improvementWorkers(allConnections, workers);
    const input: SelfImprovementRequest = { mode, goals: goals.trim(), connectionId, projectId, taskId, ...(chosen.length ? { workers: chosen } : {}) };
    const issue = improvementFormError(input);
    if (issue) { setError(issue); return; }
    setBusy(true);
    setError('');
    try { onCreated((await startSelfImprovement(input)).sessionId); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  const screen = variant === 'screen';
  const form = <form className={`${styles.form} ${screen ? panel.screen : ''}`} {...(screen ? { 'aria-label': 'Self-improvement' } : { role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'improvement-title' })} onSubmit={(event) => void submit(event)}>
    {!screen && <h2 id="improvement-title">Self-improvement</h2>}
    <p>Review recent sessions and improve the agent. The run stays in your session list, where you can pause or resume it.</p>
    <label>Mode<select value={mode} onChange={(event) => setMode(event.target.value as typeof mode)} disabled={busy}>
      <option value="general">General review</option><option value="targeted">Targeted goals</option>
    </select></label>
    {mode === 'general' ? <p className={styles.hint}>Look for recurring friction, pitfalls, missing features, workflows and personas.</p>
      : <label>Improvement goals<textarea required maxLength={12000} rows={4} value={goals} disabled={busy} onChange={(event) => setGoals(event.target.value)} /></label>}
    <label>Native connection<select required value={connectionId} disabled={busy} onChange={(event) => setConnectionId(event.target.value)}>
      <option value="">Choose a connection…</option>
      {connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name} · {connection.model}</option>)}
    </select></label>
    <div className={styles.scope}>
      <label>Project<select required value={projectId} disabled={busy} onChange={(event) => {
        setProjectId(event.target.value); setTaskId(projects.find((project) => project.id === event.target.value)?.tasks[0]?.id ?? '');
      }}>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
      <label>Task<select required value={taskId} disabled={busy} onChange={(event) => setTaskId(event.target.value)}>
        {projects.find((project) => project.id === projectId)?.tasks.map((task) => <option key={task.id} value={task.id}>{task.name}</option>)}
      </select></label>
    </div>
    <fieldset disabled={busy}>
      <legend>Optional workers</legend>
      {workers.map((slot, index) => {
        const connection = allConnections.find((c) => c.id === slot.connectionId);
        const setSlot = (next: { connectionId: string; settings: ExecutionSettings }) => setWorkers((current) => current.map((row, at) => {
          if (at === index) return next;
          // Without the first worker the second has nothing to review.
          return index === 0 && !next.connectionId ? { connectionId: '', settings: {} } : row;
        }));
        return <div key={index} className={styles.worker}>
          <label>Worker {index + 1} (optional)<select value={slot.connectionId} disabled={busy || (index > 0 && !workers[0].connectionId)}
            onChange={(event) => setSlot({ connectionId: event.target.value, settings: {} })}>
            <option value="">None</option>
            <optgroup label="Native models">
              {allConnections.filter((c) => isTextConnection(c)).map((c) => <option key={c.id} value={c.id}>{c.name} · {c.model}</option>)}
            </optgroup>
            <optgroup label="Coding agents">
              {allConnections.filter((c) => isCodingWorker(c)).map((c) => <option key={c.id} value={c.id}>{c.name} · {agentName(c.provider)}</option>)}
            </optgroup>
          </select></label>
          {connection && isCodingWorker(connection) && <ExecutionSelector executor={connection.provider} connections={[connection]} connectionId={connection.id}
            onConnectionChange={() => {}} settings={slot.settings} onChange={(settings) => setSlot({ connectionId: slot.connectionId, settings })} disabled={busy} />}
        </div>;
      })}
    </fieldset>
    <p className={styles.hint}>The native model plans and reports. Each selected worker gets a separate stage, run in sequence; the second reviews the first. With none selected, the native model implements the plan.</p>
    <p className={styles.hint}>Repository: {directory || 'Loading…'}. Changes stay uncommitted. The run does not publish or restart the server.</p>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.actions}>{!screen && <button type="button" disabled={busy} onClick={onClose}>Cancel</button>}<button type="submit" disabled={busy || !directory}>{busy ? 'Starting…' : 'Start self-improvement'}</button></div>
  </form>;
  return screen ? form : <ModalBackdrop onDismiss={onClose} disabled={busy}>{form}</ModalBackdrop>;
}
