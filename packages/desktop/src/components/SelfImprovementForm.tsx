import { usableTextConnections } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings } from '@syndatis-agent/session-view';
import React, { useEffect, useState } from 'react';

import { getConnections, getSelfImprovementInfo, listProjects, startSelfImprovement, type ConnectionConfig, type ProjectWithTasks, type SelfImprovementRequest } from '../lib/api';
import { GENERAL_PROJECT_ID } from '../lib/workspace-scope';

import ExecutionSelector from './ExecutionSelector';
import ModalBackdrop from './ModalBackdrop';
import styles from './SelfImprovementForm.module.css';

export function improvementFormError(input: SelfImprovementRequest): string | undefined {
  if (input.mode === 'targeted' && !input.goals?.trim()) return 'Targeted mode requires improvement goals.';
  if (!input.connectionId) return 'Choose a native connection.';
  if (!input.projectId || !input.taskId) return 'Choose a project and task.';
  return undefined;
}

const samePath = (a: string | undefined, b: string): boolean =>
  !!a && a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** The project the run is filed under at first: the one tied to the repository it improves, else General. */
export function defaultImprovementProject(projects: ProjectWithTasks[], directory: string): ProjectWithTasks | undefined {
  return projects.find((row) => samePath(row.defaultDirectory, directory))
    ?? projects.find((row) => row.id === GENERAL_PROJECT_ID)
    ?? projects[0];
}

export default function SelfImprovementForm({ onCreated, onClose }: { onCreated: (id: string) => void; onClose: () => void }) {
  const [mode, setMode] = useState<'general' | 'targeted'>('general');
  const [goals, setGoals] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [directory, setDirectory] = useState('');
  const [claude, setClaude] = useState<ExecutionSettings | undefined>();
  const [codex, setCodex] = useState<ExecutionSettings | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    Promise.all([getConnections(), listProjects(), getSelfImprovementInfo()]).then(([all, registry, info]) => {
      if (!alive) return;
      setConnections(usableTextConnections(all));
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
    const input: SelfImprovementRequest = { mode, goals: goals.trim(), connectionId, projectId, taskId, ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) };
    const issue = improvementFormError(input);
    if (issue) { setError(issue); return; }
    setBusy(true);
    setError('');
    try { onCreated((await startSelfImprovement(input)).sessionId); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  return <ModalBackdrop onDismiss={onClose} disabled={busy}>
    <form className={styles.form} role="dialog" aria-modal="true" aria-labelledby="improvement-title" onSubmit={(event) => void submit(event)}>
      <h2 id="improvement-title">Self-improvement</h2>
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
        <legend>Optional coding agents</legend>
        <label className={styles.check}><input type="checkbox" checked={!!claude} onChange={(event) => setClaude(event.target.checked ? {} : undefined)} />Use Claude</label>
        {claude && <ExecutionSelector executor="claude-code" connections={[]} connectionId="" onConnectionChange={() => {}} settings={claude} onChange={setClaude} disabled={busy} />}
        <label className={styles.check}><input type="checkbox" checked={!!codex} onChange={(event) => setCodex(event.target.checked ? {} : undefined)} />Use Codex</label>
        {codex && <ExecutionSelector executor="codex" connections={[]} connectionId="" onConnectionChange={() => {}} settings={codex} onChange={setCodex} disabled={busy} />}
      </fieldset>
      <p className={styles.hint}>The native model plans and reports. Each selected coding agent receives a separate stage, run in sequence. With neither selected, the native model implements the plan.</p>
      <p className={styles.hint}>Repository: {directory || 'Loading…'}. Changes stay uncommitted. The run does not publish or restart the server.</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" disabled={busy || !directory}>{busy ? 'Starting…' : 'Start self-improvement'}</button></div>
    </form>
  </ModalBackdrop>;
}
