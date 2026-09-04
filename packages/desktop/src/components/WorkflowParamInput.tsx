import type { WorkflowParameter } from '@syndatis-agent/core/types/state-machine';
import React from 'react';

import type { ConnectionConfig } from '../lib/api';

import DirectoryPicker from './DirectoryPicker';
import Select from './Select';
import styles from './WorkflowParamInput.module.css';

export interface WorkflowParamInputProps {
  param: WorkflowParameter;
  value: string;
  onChange: (v: string) => void;
  connections: ConnectionConfig[];
  id?: string;
  disabled?: boolean;
  /**
   * When set, an empty option carrying this label is prepended to the
   * connection / enum / boolean selects. Used in "pin a default" contexts
   * where leaving a value blank means "let the model decide each run".
   */
  emptyOptionLabel?: string;
}

/**
 * Renders the appropriate input widget for a single workflow parameter,
 * shared across the session launcher (workflow mode + attached-tool
 * default pinning). Widget selection, in priority order:
 *
 *   1. `enum`            → combo box of the declared values
 *   2. `connection`      → combo box of available connections
 *   3. `projectDirectory`→ directory picker
 *   4. `boolean`         → true / false combo box
 *   5. multiline/object/array → textarea
 *   6. otherwise         → text (or number) input
 */
const WorkflowParamInput: React.FC<WorkflowParamInputProps> = ({
  param: p,
  value,
  onChange,
  connections,
  id,
  disabled,
  emptyOptionLabel,
}) => {
  const emptyOption = emptyOptionLabel ? [{ value: '', label: emptyOptionLabel }] : [];

  if (p.enum && p.enum.length > 0) {
    return (
      <Select
        id={id}
        value={value}
        onChange={onChange}
        disabled={disabled}
        options={[
          ...(emptyOptionLabel ? emptyOption : value ? [] : [{ value: '', label: '— select —' }]),
          ...p.enum.map((v) => ({ value: String(v), label: String(v) })),
        ]}
      />
    );
  }

  if (p.type === 'connection') {
    return (
      <Select
        id={id}
        value={value}
        onChange={onChange}
        disabled={disabled}
        options={[
          { value: '', label: emptyOptionLabel ?? '— select a connection —' },
          ...connections.map((c) => ({ value: c.id, label: c.name })),
        ]}
      />
    );
  }

  if (p.type === 'projectDirectory') {
    return (
      <DirectoryPicker id={id} value={value} onChange={onChange} placeholder={p.placeholder} disabled={disabled} />
    );
  }

  if (p.type === 'boolean') {
    return (
      <Select
        id={id}
        value={value || (emptyOptionLabel ? '' : 'false')}
        onChange={onChange}
        disabled={disabled}
        options={[
          ...emptyOption,
          { value: 'true', label: 'true' },
          { value: 'false', label: 'false' },
        ]}
      />
    );
  }

  if (p.multiline || p.type === 'object' || p.type === 'array') {
    return (
      <textarea
        id={id}
        className={styles.textarea}
        rows={4}
        placeholder={p.placeholder}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  return (
    <input
      id={id}
      className={styles.input}
      type={p.type === 'number' ? 'number' : 'text'}
      placeholder={p.placeholder}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
};

export default WorkflowParamInput;
