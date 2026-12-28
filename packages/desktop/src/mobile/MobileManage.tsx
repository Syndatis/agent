/**
 * The desktop's editors and panels on a phone, one screen each, opened from
 * Settings: connections (with the defaults and activation), personas, MCP
 * servers, workflows, the appearance, scheduled jobs, disk space, the mesh, server updates, and
 * the self-improvement run. Each is the desktop component itself, whose grids
 * fold to one column on a narrow screen, so the phone and the desktop never
 * drift apart; what is a dialog there fills the screen here.
 */
import React, { Suspense, lazy, useCallback } from 'react';

import { useDiscardGuard } from '../hooks/useDiscardGuard';

import { BackIcon } from './icons';
import styles from './mobile.module.css';

const PermissionSettings = lazy(() => import('../components/PermissionSettings'));
const AppearancePanel = lazy(() => import('../components/AppearancePanel'));
const ConnectionEditor = lazy(() => import('../components/ConnectionEditor'));
const PersonaEditorWrapper = lazy(() => import('../components/PersonaEditorWrapper'));
const MCPServerEditor = lazy(() => import('../components/MCPServerEditor'));
const WorkflowEditor = lazy(() => import('../components/WorkflowEditor'));
const DiskSpacePanel = lazy(() => import('../components/DiskSpacePanel'));
const ResearchMap = lazy(() => import('../components/ResearchMap'));
const JobsPanel = lazy(() => import('../components/JobsPanel'));
const MeshPanel = lazy(() => import('../components/MeshPanel'));
const UpdatesPanel = lazy(() => import('../components/UpdatesPanel'));
const SelfImprovementForm = lazy(() => import('../components/SelfImprovementForm'));

export type ManageKind = 'permissions' | 'connections' | 'personas' | 'mcp' | 'workflows' | 'appearance' | 'map' | 'jobs' | 'disk' | 'mesh' | 'updates' | 'self-improvement';

export const MANAGE_ENTRIES: ReadonlyArray<{ id: ManageKind; label: string; note: string }> = [
  { id: 'permissions', label: 'Permission settings', note: 'Native tool rules, decision review and risk thresholds' },
  { id: 'connections', label: 'Connections', note: 'Models and coding agents; defaults, activation, tests' },
  { id: 'personas', label: 'Personas', note: 'Agents with their prompts, tools and connection' },
  { id: 'mcp', label: 'MCP servers', note: 'Tool servers and the abilities they provide' },
  { id: 'workflows', label: 'Workflow editor', note: 'Write or change a workflow with a model' },
  { id: 'appearance', label: 'Appearance', note: 'Title and colors of this server, compact mode of this phone' },
  { id: 'map', label: 'Research map', note: 'The areas you work on, a note on each, and a chat across several' },
  { id: 'jobs', label: 'Scheduled jobs', note: 'Timers and condition hooks that start or wake a chat' },
  { id: 'disk', label: 'Disk space', note: 'Free space, cleanups and their settings' },
  { id: 'mesh', label: 'Mesh', note: 'Other instances: their knowledge, hardware and commands' },
  { id: 'updates', label: 'Server updates', note: 'New upstream commits; update, rebuild and restart' },
  { id: 'self-improvement', label: 'Self-improvement', note: 'Start a run that improves the harness' },
];

export const MobileManage: React.FC<{
  what: ManageKind;
  onClose: () => void;
  onOpenSession: (id: string) => void;
}> = ({ what, onClose, onOpenSession }) => {
  const title = MANAGE_ENTRIES.find((entry) => entry.id === what)?.label ?? 'Manage';
  // A form with unsaved edits asks before Back throws them away.
  const { setDirty, confirmDiscard } = useDiscardGuard('Leave and discard your unsaved changes?');
  const back = useCallback(() => {
    if (confirmDiscard()) onClose();
  }, [confirmDiscard, onClose]);
  return (
    <div className={styles.screen} data-testid={`m-manage-${what}`}>
      <header className={styles.topBar}>
        <button type="button" className={styles.iconButton} onClick={back} aria-label="Back">
          <BackIcon />
        </button>
        <div className={styles.topTitle}>{title}</div>
      </header>
      <div className={styles.manageBody}>
        <Suspense fallback={<div className={styles.empty}>Loading…</div>}>
          {what === 'permissions' && <PermissionSettings onClose={onClose} />}
          {what === 'connections' && <ConnectionEditor onClose={onClose} initialMode="list" onDirtyChange={setDirty} />}
          {what === 'personas' && <PersonaEditorWrapper onClose={onClose} onDirtyChange={setDirty} />}
          {what === 'mcp' && <MCPServerEditor onClose={onClose} initialMode="list" onDirtyChange={setDirty} />}
          {what === 'workflows' && <WorkflowEditor onClose={onClose} />}
          {what === 'appearance' && <AppearancePanel onClose={onClose} variant="screen" />}
          {what === 'map' && <ResearchMap variant="screen" onOpenSession={onOpenSession} />}
          {what === 'jobs' && <JobsPanel variant="screen" onClose={onClose} onOpenSession={onOpenSession} />}
          {what === 'disk' && <DiskSpacePanel variant="screen" onClose={onClose} onOpenSession={onOpenSession} />}
          {what === 'mesh' && <MeshPanel variant="screen" onClose={onClose} />}
          {what === 'updates' && <UpdatesPanel variant="screen" onClose={onClose} />}
          {what === 'self-improvement' && <SelfImprovementForm variant="screen" onClose={onClose} onCreated={onOpenSession} />}
        </Suspense>
      </div>
    </div>
  );
};

export default MobileManage;
