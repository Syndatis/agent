/**
 * Change the model and effort of a chat that runs a coding agent (Claude Code,
 * Codex, Antigravity, Mistral Agents). The chat keeps its session and its
 * connection; the server applies the change from the chat's next turn.
 */
import type { ExecutorModelCatalog } from '@syndatis-agent/session-view';
import React, { useState } from 'react';

import { agentDefaultLabel, agentName, effortLabel } from '../lib/agent-labels';
import { switchSessionConnection } from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './ConnectionSwitcher.module.css';

const CUSTOM_MODEL = '__custom';

export interface AgentSettings {
  model?: string;
  effort?: string;
}

interface Props {
  sessionId: string;
  provider: string;
  /** What the chat runs on now. */
  model?: string;
  effort?: string;
  /** The agent's own models and efforts; null while they load. */
  catalog: ExecutorModelCatalog | null;
  running: boolean;
  onChanged: (settings: AgentSettings) => void;
  onCancel?: () => void;
}

export default function AgentSettingsSwitcher({ sessionId, provider, model, effort, catalog, running, onChanged, onCancel }: Props) {
  const listed = (id: string | undefined) => !!id && !!catalog?.models.some((m) => m.id === id);
  const [nextModel, setNextModel] = useState(model ?? '');
  const [custom, setCustom] = useState(false);
  const [nextEffort, setNextEffort] = useState(effort ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isCustom = custom || (!!nextModel && !!catalog && !listed(nextModel) && nextModel !== model);
  const chosen = catalog?.models.find((m) => m.id === nextModel);
  const listedEfforts = chosen?.efforts ?? catalog?.efforts ?? [];
  // The effort in use stays in the list when the catalogue did not load.
  const efforts = nextEffort && !listedEfforts.includes(nextEffort) && !chosen ? [...listedEfforts, nextEffort] : listedEfforts;
  const unchanged = (nextModel.trim() || undefined) === model && (nextEffort || undefined) === effort;

  const pickModel = (value: string) => {
    setCustom(value === CUSTOM_MODEL);
    const id = value === CUSTOM_MODEL ? '' : value;
    setNextModel(id);
    // An effort the new model lacks would be refused: fall to one it has.
    const next = catalog?.models.find((m) => m.id === id);
    if (next?.efforts && nextEffort && !next.efforts.includes(nextEffort)) {
      setNextEffort(next.defaultEffort && next.efforts.includes(next.defaultEffort) ? next.defaultEffort : next.efforts[0] ?? '');
    }
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      // Only what changed is sent; null puts it back to the default. A model
      // change always names the effort shown here: the server drops the old
      // effort when a model changes and none is named.
      const modelChanged = (nextModel.trim() || undefined) !== model;
      const effortChanged = (nextEffort || undefined) !== effort;
      const result = await switchSessionConnection(sessionId, undefined, {
        ...(modelChanged ? { model: nextModel.trim() || null } : {}),
        ...(modelChanged || effortChanged ? { effort: nextEffort || null } : {}),
      });
      onChanged({ model: result.model, effort: result.effort });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className={styles.switcher} aria-label="Change model and effort" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <label>
        Model
        <select value={isCustom ? CUSTOM_MODEL : nextModel} onChange={(e) => pickModel(e.target.value)} disabled={busy}>
          <option value="">{catalog ? agentDefaultLabel(provider) : 'Loading models…'}</option>
          {model && !listed(model) && <option value={model}>{model} (current)</option>}
          {catalog?.models.map((m) => (
            <option key={m.id} value={m.id}>{m.name}{m.id === model ? ' (current)' : ''}</option>
          ))}
          <option value={CUSTOM_MODEL}>Custom model ID…</option>
        </select>
      </label>
      {isCustom && (
        <label>
          Custom model ID
          <input value={nextModel} maxLength={200} onChange={(e) => setNextModel(e.target.value)} placeholder={`Exact model ID ${agentName(provider)} accepts`} disabled={busy} />
        </label>
      )}
      <label>
        Effort
        <select value={nextEffort} onChange={(e) => setNextEffort(e.target.value)} disabled={busy || efforts.length === 0}>
          <option value="">{efforts.length === 0 ? 'No effort levels for this model' : chosen?.defaultEffort ? `Model default · ${chosen.defaultEffort}` : 'Model default'}</option>
          {efforts.map((e) => (
            <option key={e} value={e}>{effortLabel(e)}{e === effort && (nextModel || undefined) === model ? ' (current)' : ''}</option>
          ))}
        </select>
      </label>
      <p className={styles.hint}>
        {running
          ? 'The turn in progress finishes on the current model and effort. The change applies from the next turn.'
          : 'The change applies from the next turn.'}
        {catalog?.warning ? ` ${catalog.warning}` : ''}
      </p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.buttons}>
        {onCancel && <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>}
        <button type="submit" className={styles.primary} disabled={busy || unchanged || (isCustom && !nextModel.trim())}>
          {busy ? 'Changing…' : 'Change'}
        </button>
      </div>
    </form>
  );
}
