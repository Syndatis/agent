import type { ExecutionSettings, ExecutorModelCatalog, TaskExecutor } from '@syndatis-agent/session-view';
import React, { useEffect, useId, useState } from 'react';

import { getExecutorModels, type ConnectionConfig } from '../lib/api';

import styles from './ExecutionSelector.module.css';

interface Props {
  executor: TaskExecutor;
  onExecutorChange?: (executor: TaskExecutor) => void;
  connections: ConnectionConfig[];
  connectionId: string;
  onConnectionChange: (id: string) => void;
  settings: ExecutionSettings;
  onChange: (settings: ExecutionSettings) => void;
  disabled?: boolean;
  nativeReason?: string;
}

export default function ExecutionSelector({ executor, onExecutorChange, connections, connectionId, onConnectionChange, settings, onChange, disabled, nativeReason }: Props) {
  const id = useId();
  const [catalog, setCatalog] = useState<ExecutorModelCatalog>({ models: [], efforts: [] });
  const [loading, setLoading] = useState(false);
  const [custom, setCustom] = useState(false);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setCatalog({ models: [], efforts: [] });
    Promise.resolve().then(() => getExecutorModels(executor, executor === 'syndatis' ? connectionId : undefined))
      .then((rows) => { if (alive) setCatalog(rows); })
      .catch(() => { if (alive) setCatalog({ models: [], efforts: [], warning: 'Could not load models. Use the default or enter a model ID.' }); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [executor, connectionId]);
  const defaultModel = catalog.models.find((model) => model.id === catalog.defaultModel);
  const selected = catalog.models.find((model) => model.id === (settings.model || catalog.defaultModel));
  const efforts = selected?.efforts ?? catalog.efforts;
  const connection = connections.find((c) => c.id === connectionId);
  const defaultLabel = executor === 'syndatis' && connection?.model ? `Connection default · ${connection.model}`
    : catalog.defaultModel ? `Default · ${defaultModel?.name ?? catalog.defaultModel}` : 'Executor default';
  const customModel = custom || (!!settings.model && !selected);
  const reset = () => { setCustom(false); onChange({}); };
  return <div className={styles.container}>
    <div className={styles.grid}>
      <label htmlFor={`${id}-executor`}>Executor<select id={`${id}-executor`} value={executor} disabled={disabled || !onExecutorChange} onChange={(e) => { reset(); onExecutorChange?.(e.target.value as TaskExecutor); }}>
        <option value="syndatis">Syndatis</option><option value="claude-code">Claude Code (CC)</option><option value="codex">Codex</option>
      </select></label>
      {executor === 'syndatis' && <label htmlFor={`${id}-connection`}>Connection<select id={`${id}-connection`} value={connectionId} disabled={disabled} onChange={(e) => { reset(); onConnectionChange(e.target.value); }}>
        <option value="">Server default connection</option>{connections.map((c) => <option key={c.id} value={c.id}>{c.name} · {c.provider}</option>)}
      </select></label>}
      <label htmlFor={`${id}-model`}>Model<select id={`${id}-model`} value={customModel ? '__custom' : settings.model ?? ''} disabled={disabled} onChange={(e) => {
        const value = e.target.value; setCustom(value === '__custom'); onChange({ model: value === '__custom' ? '' : value || undefined });
      }}>
        <option value="">{defaultLabel}</option>{catalog.models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}<option value="__custom">Custom model ID…</option>
      </select></label>
      <label htmlFor={`${id}-effort`}>Effort<select id={`${id}-effort`} value={settings.effort ?? ''} disabled={disabled || loading || efforts.length === 0} onChange={(e) => onChange({ ...settings, effort: e.target.value || undefined })}>
        <option value="">{selected?.defaultEffort ? `Model default · ${selected.defaultEffort}` : 'Model default'}</option>{efforts.map((effort) => <option key={effort} value={effort}>{effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1)}</option>)}
      </select></label>
    </div>
    {customModel && <label htmlFor={`${id}-custom`}>Custom model ID<input id={`${id}-custom`} maxLength={200} required disabled={disabled} value={settings.model ?? ''} onChange={(e) => onChange({ model: e.target.value })} placeholder="Exact model ID supported by this executor" /></label>}
    {nativeReason && <p className={styles.hint}>{nativeReason}</p>}
    <p className={styles.hint} role="status">{loading ? 'Loading available models…' : catalog.warning ?? (efforts.length ? 'Model and effort apply to this session. Available effort levels depend on the model.' : 'This executor reports no adjustable effort for the selected model.')}</p>
  </div>;
}
