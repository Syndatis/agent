import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import React, { useState } from 'react';

import type { ChatWorkflowToolSpec, ConnectionConfig } from '../lib/api';

import ModalBackdrop from './ModalBackdrop';
import Select from './Select';
import WorkflowParamInput from './WorkflowParamInput';
import styles from './WorkflowToolsPicker.module.css';

export interface WorkflowOption {
  id: string;
  config: StateGraphConfig;
}

/** Pin state: workflowId → paramName → raw string value (key present = pinned). */
export type WorkflowPins = Record<string, Record<string, string>>;

export interface WorkflowToolsPickerProps {
  workflows: WorkflowOption[];
  connections: ConnectionConfig[];
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  pins: WorkflowPins;
  onSetPin: (workflowId: string, name: string, value: string) => void;
  onUnsetPin: (workflowId: string, name: string) => void;
  /** Intro line describing what attaching these tools does in this context. */
  hint?: string;
}

/**
 * Coerce the picker's selection + pins into the `ChatWorkflowToolSpec[]` sent
 * to the server (chat create) or stored on a persona. A param is pinned only
 * when its key is present (a fixed default, possibly empty); `projectDirectory`
 * params are never pinned (auto-filled from the chat's directory).
 */
export function buildWorkflowToolSpecs(
  selectedIds: Set<string>,
  pins: WorkflowPins,
  workflows: WorkflowOption[],
): ChatWorkflowToolSpec[] {
  const specs: ChatWorkflowToolSpec[] = [];
  for (const id of selectedIds) {
    const wf = workflows.find((w) => w.id === id);
    if (!wf) continue;
    const p = pins[id] ?? {};
    const pinnedParams: Record<string, unknown> = {};
    for (const decl of wf.config.inputParameters ?? []) {
      if (decl.type === 'projectDirectory') continue;
      if (!(decl.name in p)) continue;
      const raw = p[decl.name] ?? '';
      if (decl.type === 'number') {
        const n = Number(raw);
        pinnedParams[decl.name] = raw !== '' && Number.isFinite(n) ? n : raw;
      } else if (decl.type === 'boolean') {
        pinnedParams[decl.name] = raw === 'true';
      } else if ((decl.type === 'object' || decl.type === 'array') && raw.trim() !== '') {
        try {
          pinnedParams[decl.name] = JSON.parse(raw);
        } catch {
          pinnedParams[decl.name] = raw;
        }
      } else {
        pinnedParams[decl.name] = raw;
      }
    }
    specs.push({ workflowId: id, ...(Object.keys(pinnedParams).length > 0 ? { pinnedParams } : {}) });
  }
  return specs;
}

/** Inverse of buildWorkflowToolSpecs — seed the picker state from stored specs. */
export function pinsFromSpecs(specs: ChatWorkflowToolSpec[] | undefined): {
  ids: Set<string>;
  pins: WorkflowPins;
} {
  const ids = new Set<string>();
  const pins: WorkflowPins = {};
  for (const s of specs ?? []) {
    if (!s?.workflowId) continue;
    ids.add(s.workflowId);
    if (s.pinnedParams) {
      pins[s.workflowId] = {};
      for (const [k, v] of Object.entries(s.pinnedParams)) {
        pins[s.workflowId][k] =
          typeof v === 'string'
            ? v
            : typeof v === 'number' || typeof v === 'boolean'
              ? String(v)
              : JSON.stringify(v);
      }
    }
  }
  return { ids, pins };
}

/**
 * Checklist of workflows to attach as inline tools, each with an optional
 * "Set defaults…" popup for pinning its parameters. Shared by the chat
 * launcher and the persona editor.
 */
const WorkflowToolsPicker: React.FC<WorkflowToolsPickerProps> = ({
  workflows,
  connections,
  selectedIds,
  onToggle,
  pins,
  onSetPin,
  onUnsetPin,
  hint,
}) => {
  const [pinsModalWorkflowId, setPinsModalWorkflowId] = useState<string | null>(null);

  if (workflows.length === 0) {
    return (
      <span className={styles.typeHint}>No saved workflows. Create one via the Workflow Editor.</span>
    );
  }

  return (
    <>
      <span className={styles.typeHint}>
        {hint ??
          'Attach workflows the assistant can run inline as tools. Pin default values for a workflow’s parameters; the project directory is filled in automatically.'}
      </span>
      <div className={styles.list}>
        {workflows.map((w) => {
          const checked = selectedIds.has(w.id);
          const pinnable = (w.config.inputParameters ?? []).filter(
            (p) => p.type !== 'projectDirectory',
          );
          const pinnedCount = Object.keys(pins[w.id] ?? {}).length;
          return (
            <div key={w.id} className={styles.row}>
              <label className={styles.checkRow} title={w.config.description}>
                <input type="checkbox" checked={checked} onChange={() => onToggle(w.id)} />
                <span>{w.config.name ?? w.id}</span>
              </label>
              {checked && pinnable.length > 0 && (
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => setPinsModalWorkflowId(w.id)}
                >
                  Set defaults…{pinnedCount > 0 ? ` (${pinnedCount})` : ''}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {pinsModalWorkflowId &&
        (() => {
          const w = workflows.find((x) => x.id === pinsModalWorkflowId);
          if (!w) return null;
          return (
            <PinDefaultsModal
              workflow={w}
              connections={connections}
              values={pins[w.id] ?? {}}
              onSet={(name, value) => onSetPin(w.id, name, value)}
              onUnset={(name) => onUnsetPin(w.id, name)}
              onClose={() => setPinsModalWorkflowId(null)}
            />
          );
        })()}
    </>
  );
};

type PinMode = 'runtime' | 'empty' | 'value';

interface PinDefaultsModalProps {
  workflow: WorkflowOption;
  connections: ConnectionConfig[];
  values: Record<string, string>;
  onSet: (name: string, value: string) => void;
  onUnset: (name: string) => void;
  onClose: () => void;
}

/**
 * Popup for pinning default parameter values. Each param has three modes:
 * choose at runtime (unpinned; the model decides), empty (pinned blank), or a
 * fixed value. `projectDirectory` params are omitted (auto-filled).
 */
const PinDefaultsModal: React.FC<PinDefaultsModalProps> = ({
  workflow,
  connections,
  values,
  onSet,
  onUnset,
  onClose,
}) => {
  const pinnable = (workflow.config.inputParameters ?? []).filter(
    (p) => p.type !== 'projectDirectory',
  );
  const [modes, setModes] = useState<Record<string, PinMode>>(() => {
    const m: Record<string, PinMode> = {};
    for (const p of pinnable) {
      m[p.name] = !(p.name in values)
        ? p.type === 'connection'
          ? 'value'
          : 'runtime'
        : values[p.name] === ''
          ? 'empty'
          : 'value';
    }
    return m;
  });
  const setMode = (name: string, mode: PinMode) => {
    setModes((prev) => ({ ...prev, [name]: mode }));
    if (mode === 'runtime') onUnset(name);
    else if (mode === 'empty') onSet(name, '');
    else onSet(name, values[name] ?? '');
  };
  return (
    <ModalBackdrop className={styles.modalBackdrop} onDismiss={onClose}>
      <div className={styles.modal} role="dialog" aria-modal="true">
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>
            Default parameters — {workflow.config.name ?? workflow.id}
          </span>
        </div>
        <div className={styles.modalBody}>
          <span className={styles.typeHint}>
            Choose at runtime = the assistant picks a value each call. Empty = pin an
            explicitly-blank value. Fixed value = always use what you enter.
          </span>
          {pinnable.map((p) => {
            const mode = modes[p.name] ?? 'runtime';
            return (
              <div key={p.name} className={styles.field}>
                <label className={styles.fieldLabel} htmlFor={`pin-${workflow.id}-${p.name}`}>
                  {p.label ?? p.name}
                  {p.required ? ' *' : ''}
                </label>
                <Select
                  value={mode}
                  onChange={(m) => setMode(p.name, m as PinMode)}
                  options={[
                    { value: 'runtime', label: '— choose at runtime —' },
                    { value: 'empty', label: '— empty —' },
                    { value: 'value', label: 'Fixed value…' },
                  ]}
                />
                {mode === 'value' && (
                  <WorkflowParamInput
                    id={`pin-${workflow.id}-${p.name}`}
                    param={p}
                    value={values[p.name] ?? ''}
                    onChange={(v) => onSet(p.name, v)}
                    connections={connections}
                  />
                )}
                {p.description && <span className={styles.typeHint}>{p.description}</span>}
              </div>
            );
          })}
        </div>
        <div className={styles.modalFooter}>
          <button type="button" className={styles.doneButton} onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};

export default WorkflowToolsPicker;
