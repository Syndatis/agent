import type {
  StateConfig,
  StateType,
  AbilityIdentifier,
  HumanOption as CoreHumanOption,
  OperationParam as CoreOperationParam,
  HistoryMode,
  BaseStateConfig,
  SimpleTaskStateConfig,
  ForeachStateConfig,
  DecisionStateConfig,
  HumanInTheLoopStateConfig,
  OperationStateConfig,
  EndStateConfig,
} from '@syndatis-agent/core/types';
import React, { useState, useCallback, useEffect } from 'react';

import { DelimitedInput, formatCommaList, parseCommaList } from '../DelimitedInput';
import ModalBackdrop from '../ModalBackdrop';
import Select from '../Select';
import styles from '../StateEditor.module.css';

import { AbilitySelector } from './AbilitySelector';
import { HumanOptionEditor } from './HumanOptionEditor';
import { OperationParamEditor } from './OperationParamEditor';
import { ProviderEditor } from './ProviderEditor';
import { TransitionEditor } from './TransitionEditor';


/**
 * State type descriptions.
 */
const STATE_TYPE_INFO: Record<StateType, { label: string; description: string }> = {
  SimpleTask: {
    label: 'Simple Task',
    description: 'LLM performs a task with specific abilities and tools',
  },
  Foreach: {
    label: 'Foreach Loop',
    description: 'Iterates over a collection from a provider',
  },
  Decision: {
    label: 'Decision',
    description: 'Branches based on conditions (auto) or LLM choice (manual)',
  },
  HumanInTheLoop: {
    label: 'Human in the Loop',
    description: 'Pauses for human interaction via UI',
  },
  Operation: {
    label: 'Operation',
    description: 'LLM must call a specific transition with structured parameters',
  },
  Subagent: {
    label: 'Subagent',
    description: 'Runs another workflow as a child agent and returns its result',
  },
  ParallelSubagents: {
    label: 'Parallel Subagents',
    description: 'Runs several child agents concurrently, each on its own connection',
  },
  End: {
    label: 'End',
    description: 'Terminal state that finalizes the workflow',
  },
};

/**
 * Default state data for each type.
 */
function getDefaultStateData(type: StateType, name: string): StateConfig {
  const base: BaseStateConfig = {
    name,
    description: '',
    type,
    historyMode: 'retain',
  };

  switch (type) {
    case 'SimpleTask': {
      const state: SimpleTaskStateConfig = {
        ...base,
        type: 'SimpleTask',
        prompt: '',
        abilities: [],
        transitions: [],
      };
      return state;
    }
    case 'Foreach': {
      const state: ForeachStateConfig = {
        ...base,
        type: 'Foreach',
        collectionProvider: { type: 'expression', expression: 'params.get("items") || []' },
        iteratorParam: 'item',
        repeatTransition: '',
        finishTransition: '',
      };
      return state;
    }
    case 'Decision': {
      const state: DecisionStateConfig = {
        ...base,
        type: 'Decision',
        mode: 'auto',
        transitions: [],
      };
      return state;
    }
    case 'HumanInTheLoop': {
      const state: HumanInTheLoopStateConfig = {
        ...base,
        type: 'HumanInTheLoop',
        prompt: '',
        options: [],
      };
      return state;
    }
    case 'Operation': {
      const state: OperationStateConfig = {
        ...base,
        type: 'Operation',
        prompt: '',
        requiredTransition: 'complete',
        requiredParams: [],
        targetState: '',
      };
      return state;
    }
    case 'End': {
      const state: EndStateConfig = {
        ...base,
        type: 'End',
        outputParams: [],
        successMessage: '',
      };
      return state;
    }
    // Subagent / ParallelSubagents aren't authored from the editor palette;
    // return the base so the exhaustive return is satisfied.
    default:
      return base as unknown as StateConfig;
  }
}

interface WorkflowStateModalProps {
  onClose: () => void;
  /** Applies the edited state; a rejection keeps the modal open with the reason shown. */
  onSave: (data: StateConfig) => Promise<void>;
  initialData: StateConfig;
  existingStates?: string[];
  allowTrustedExpressions?: boolean;
}

export const WorkflowStateModal: React.FC<WorkflowStateModalProps> = ({
  onClose,
  onSave,
  initialData,
  existingStates = [],
  allowTrustedExpressions = false,
}) => {
  const [stateData, setStateData] = useState<StateConfig>(initialData);
  const [activeTab, setActiveTab] = useState<'basic' | 'config' | 'advanced'>('basic');
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setStateData(initialData);
  }, [initialData]);

  const handleTypeChange = useCallback((newType: StateType) => {
    setStateData((prev) => {
      const newData = getDefaultStateData(newType, prev.name);
      // Preserve common fields
      if ('description' in prev) newData.description = prev.description;
      if ('historyMode' in prev) newData.historyMode = prev.historyMode;
      if ('errorTransition' in prev) newData.errorTransition = prev.errorTransition;
      if ('maxRetries' in prev) newData.maxRetries = prev.maxRetries;
      if ('timeout' in prev) newData.timeout = prev.timeout;
      if ('spawnConfig' in prev) newData.spawnConfig = prev.spawnConfig;
      return newData;
    });
  }, []);

  const updateStateData = useCallback(<T extends StateConfig>(updates: Partial<T>) => {
    setStateData((prev) => ({ ...prev, ...updates } as StateConfig));
  }, []);

  const validate = useCallback((): boolean => {
    const errs: string[] = [];

    if (!stateData.name.trim()) {
      errs.push('State name is required');
    }

    if (!stateData.description.trim()) {
      errs.push('State description is required');
    }

    // Type-specific validation
    switch (stateData.type) {
      case 'SimpleTask': {
        const st = stateData as SimpleTaskStateConfig;
        if (!st.prompt.trim()) {
          errs.push('Prompt is required for SimpleTask');
        }
        if (st.transitions.length === 0) {
          errs.push('At least one transition is required');
        }
        break;
      }
      case 'Foreach': {
        const ft = stateData as ForeachStateConfig;
        if (!ft.iteratorParam.trim()) {
          errs.push('Iterator parameter name is required');
        }
        if (!ft.repeatTransition.trim()) {
          errs.push('Repeat transition is required');
        }
        if (!ft.finishTransition.trim()) {
          errs.push('Finish transition is required');
        }
        break;
      }
      case 'Decision': {
        const dt = stateData as DecisionStateConfig;
        if (dt.transitions.length < 2) {
          errs.push('Decision state requires at least 2 transitions');
        }
        if (dt.mode === 'auto' && !dt.decisionProvider) {
          errs.push('Decision provider is required for auto mode');
        }
        if (dt.mode === 'manual' && !dt.decisionPrompt?.trim()) {
          errs.push('Decision prompt is required for manual mode');
        }
        break;
      }
      case 'HumanInTheLoop': {
        const ht = stateData as HumanInTheLoopStateConfig;
        if (!ht.prompt.trim()) {
          errs.push('Prompt is required for HumanInTheLoop');
        }
        if (ht.options.length === 0) {
          errs.push('At least one option is required');
        }
        break;
      }
      case 'Operation': {
        const op = stateData as OperationStateConfig;
        if (!op.prompt.trim()) {
          errs.push('Prompt is required for Operation');
        }
        if (!op.requiredTransition.trim()) {
          errs.push('Required transition name is required');
        }
        if (!op.targetState.trim()) {
          errs.push('Target state is required');
        }
        break;
      }
      case 'End':
        // End state has no required fields beyond base
        break;
    }

    setErrors(errs);
    return errs.length === 0;
  }, [stateData]);

  const handleSave = useCallback(async () => {
    if (!validate()) return;
    setSaving(true);
    try {
      await onSave(stateData);
      onClose();
    } catch (err) {
      setErrors([err instanceof Error ? err.message : 'The state could not be saved']);
      setSaving(false);
    }
  }, [validate, stateData, onSave, onClose]);

  return (
    <ModalBackdrop className={styles.modalBackdrop}>
      <div className={styles.workflowStateModal} role="dialog" aria-modal="true" aria-label={`Edit state ${initialData.name}`}>
        <button className={styles.modalClose} onClick={onClose} aria-label="Close" title="Close">
          &times;
        </button>

        <h3>{`Edit State: ${stateData.name}`}</h3>

        {/* Tab navigation */}
        <div className={styles.modalTabs}>
          <button
            className={`${styles.modalTab} ${activeTab === 'basic' ? styles.active : ''}`}
            onClick={() => setActiveTab('basic')}
          >
            Basic
          </button>
          <button
            className={`${styles.modalTab} ${activeTab === 'config' ? styles.active : ''}`}
            onClick={() => setActiveTab('config')}
          >
            Configuration
          </button>
          <button
            className={`${styles.modalTab} ${activeTab === 'advanced' ? styles.active : ''}`}
            onClick={() => setActiveTab('advanced')}
          >
            Advanced
          </button>
        </div>

        {/* Error display */}
        {errors.length > 0 && (
          <div className={styles.validationErrors}>
            {errors.map((error, i) => (
              <div key={i} className={styles.validationError}>
                {error}
              </div>
            ))}
          </div>
        )}

        {/* Basic tab */}
        {activeTab === 'basic' && (
          <div className={styles.modalTabContent}>
            <label>
              Name:
              <input
                type="text"
                value={stateData.name}
                onChange={(e) => updateStateData({ name: e.target.value })}
                placeholder="Enter state name"
              />
            </label>

            <label>
              State Type:
              <Select
                value={stateData.type}
                onChange={(v) => handleTypeChange(v as StateType)}
                options={Object.entries(STATE_TYPE_INFO).map(([type, info]) => ({
                  value: type,
                  label: info.label,
                }))}
              />
            </label>

            <div className={styles.typeDescription}>
              {STATE_TYPE_INFO[stateData.type].description}
            </div>

            <label>
              Description:
              <textarea
                value={stateData.description}
                onChange={(e) => updateStateData({ description: e.target.value })}
                rows={3}
                placeholder="Describe the purpose of this state"
              />
            </label>
          </div>
        )}

        {/* Configuration tab - type-specific */}
        {activeTab === 'config' && (
          <div className={styles.modalTabContent}>
            {/* SimpleTask configuration */}
            {stateData.type === 'SimpleTask' && (
              <>
                <label>
                  Prompt:
                  <textarea
                    value={(stateData as SimpleTaskStateConfig).prompt}
                    onChange={(e) =>
                      updateStateData<SimpleTaskStateConfig>({ prompt: e.target.value })
                    }
                    rows={4}
                    placeholder="Task prompt with ${paramName} substitution"
                  />
                </label>

                <AbilitySelector
                  selectedAbilities={(stateData as SimpleTaskStateConfig).abilities}
                  onChange={(abilities) =>
                    updateStateData<SimpleTaskStateConfig>({ abilities: abilities as AbilityIdentifier[] })
                  }
                  label="Required Abilities"
                />

                <TransitionEditor
                  transitions={(stateData as SimpleTaskStateConfig).transitions}
                  onChange={(transitions) =>
                    updateStateData<SimpleTaskStateConfig>({ transitions })
                  }
                  existingStates={existingStates}
                  showConditions={false}
                />
              </>
            )}

            {/* Foreach configuration */}
            {stateData.type === 'Foreach' && (
              <>
                <ProviderEditor
                  provider={(stateData as ForeachStateConfig).collectionProvider}
                  onChange={(collectionProvider) =>
                    updateStateData<ForeachStateConfig>({ collectionProvider })
                  }
                  label="Collection Provider"
                  allowTrusted={allowTrustedExpressions}
                />

                <label>
                  Iterator Parameter:
                  <input
                    type="text"
                    value={(stateData as ForeachStateConfig).iteratorParam}
                    onChange={(e) =>
                      updateStateData<ForeachStateConfig>({ iteratorParam: e.target.value })
                    }
                    placeholder="Variable name for current item"
                  />
                </label>

                <label>
                  Index Parameter (optional):
                  <input
                    type="text"
                    value={(stateData as ForeachStateConfig).indexParam || ''}
                    onChange={(e) =>
                      updateStateData<ForeachStateConfig>({
                        indexParam: e.target.value || undefined,
                      })
                    }
                    placeholder="Variable name for current index"
                  />
                </label>

                <label>
                  Repeat Transition (target state for each item):
                  <Select
                    value={(stateData as ForeachStateConfig).repeatTransition}
                    onChange={(v) =>
                      updateStateData<ForeachStateConfig>({ repeatTransition: v })
                    }
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    emptyLabel="No states defined"
                  />
                </label>

                <label>
                  Finish Transition (target state when done):
                  <Select
                    value={(stateData as ForeachStateConfig).finishTransition}
                    onChange={(v) =>
                      updateStateData<ForeachStateConfig>({ finishTransition: v })
                    }
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    emptyLabel="No states defined"
                  />
                </label>
              </>
            )}

            {/* Decision configuration */}
            {stateData.type === 'Decision' && (
              <>
                <label>
                  Decision Mode:
                  <Select
                    value={(stateData as DecisionStateConfig).mode}
                    onChange={(v) =>
                      updateStateData<DecisionStateConfig>({
                        mode: v as 'auto' | 'manual',
                      })
                    }
                    options={[
                      { value: 'auto', label: 'Auto (condition-based)' },
                      { value: 'manual', label: 'Manual (LLM choice)' },
                    ]}
                  />
                </label>

                {(stateData as DecisionStateConfig).mode === 'auto' && (
                  <ProviderEditor
                    provider={(stateData as DecisionStateConfig).decisionProvider}
                    onChange={(decisionProvider) =>
                      updateStateData<DecisionStateConfig>({ decisionProvider })
                    }
                    label="Decision Provider"
                    allowTrusted={allowTrustedExpressions}
                  />
                )}

                {(stateData as DecisionStateConfig).mode === 'manual' && (
                  <>
                    <label>
                      Decision Prompt:
                      <textarea
                        value={(stateData as DecisionStateConfig).decisionPrompt || ''}
                        onChange={(e) =>
                          updateStateData<DecisionStateConfig>({ decisionPrompt: e.target.value })
                        }
                        rows={3}
                        placeholder="Prompt for LLM to make a decision"
                      />
                    </label>

                    <AbilitySelector
                      selectedAbilities={(stateData as DecisionStateConfig).abilities || []}
                      onChange={(abilities) =>
                        updateStateData<DecisionStateConfig>({ abilities: abilities as AbilityIdentifier[] })
                      }
                      label="Available Abilities (for gathering info)"
                    />
                  </>
                )}

                <TransitionEditor
                  transitions={(stateData as DecisionStateConfig).transitions}
                  onChange={(transitions) =>
                    updateStateData<DecisionStateConfig>({ transitions })
                  }
                  existingStates={existingStates}
                  showConditions={(stateData as DecisionStateConfig).mode === 'auto'}
                />
              </>
            )}

            {/* HumanInTheLoop configuration */}
            {stateData.type === 'HumanInTheLoop' && (
              <>
                <label>
                  Prompt (shown to human):
                  <textarea
                    value={(stateData as HumanInTheLoopStateConfig).prompt}
                    onChange={(e) =>
                      updateStateData<HumanInTheLoopStateConfig>({ prompt: e.target.value })
                    }
                    rows={3}
                    placeholder="Message displayed to the human"
                  />
                </label>

                <HumanOptionEditor
                  options={(stateData as HumanInTheLoopStateConfig).options}
                  onChange={(options) =>
                    updateStateData<HumanInTheLoopStateConfig>({ options: options as CoreHumanOption[] })
                  }
                  existingStates={existingStates}
                />

                <label>
                  Default Option (on timeout):
                  <Select
                    value={(stateData as HumanInTheLoopStateConfig).defaultOption || ''}
                    onChange={(v) =>
                      updateStateData<HumanInTheLoopStateConfig>({
                        defaultOption: v || undefined,
                      })
                    }
                    options={[
                      { value: '', label: 'None (timeout is error)' },
                      ...(stateData as HumanInTheLoopStateConfig).options.map((opt) => ({
                        value: opt.name,
                        label: opt.label,
                      })),
                    ]}
                  />
                </label>
              </>
            )}

            {/* Operation configuration */}
            {stateData.type === 'Operation' && (
              <>
                <label>
                  Prompt:
                  <textarea
                    value={(stateData as OperationStateConfig).prompt}
                    onChange={(e) =>
                      updateStateData<OperationStateConfig>({ prompt: e.target.value })
                    }
                    rows={3}
                    placeholder="Task prompt for the LLM"
                  />
                </label>

                <AbilitySelector
                  selectedAbilities={(stateData as OperationStateConfig).abilities || []}
                  onChange={(abilities) =>
                    updateStateData<OperationStateConfig>({ abilities: abilities as AbilityIdentifier[] })
                  }
                  label="Available Abilities"
                />

                <label>
                  Required Transition Name:
                  <input
                    type="text"
                    value={(stateData as OperationStateConfig).requiredTransition}
                    onChange={(e) =>
                      updateStateData<OperationStateConfig>({ requiredTransition: e.target.value })
                    }
                    placeholder="e.g., complete, submit"
                  />
                </label>

                <label>
                  Target State:
                  <Select
                    value={(stateData as OperationStateConfig).targetState}
                    onChange={(v) =>
                      updateStateData<OperationStateConfig>({ targetState: v })
                    }
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    emptyLabel="No states defined"
                  />
                </label>

                <OperationParamEditor
                  params={(stateData as OperationStateConfig).requiredParams}
                  onChange={(requiredParams) =>
                    updateStateData<OperationStateConfig>({ requiredParams: requiredParams as CoreOperationParam[] })
                  }
                />
              </>
            )}

            {/* End configuration */}
            {stateData.type === 'End' && (
              <>
                <label>
                  Output Parameters (comma-separated):
                  <DelimitedInput<string[]>
                    value={(stateData as EndStateConfig).outputParams ?? []}
                    parse={parseCommaList}
                    format={formatCommaList}
                    onChange={(outputParams) => updateStateData<EndStateConfig>({ outputParams })}
                    placeholder="param1, param2, param3"
                  />
                </label>

                <label>
                  Success Message:
                  <textarea
                    value={(stateData as EndStateConfig).successMessage || ''}
                    onChange={(e) =>
                      updateStateData<EndStateConfig>({ successMessage: e.target.value })
                    }
                    rows={2}
                    placeholder="Message shown on workflow completion"
                  />
                </label>
              </>
            )}
          </div>
        )}

        {/* Advanced tab */}
        {activeTab === 'advanced' && (
          <div className={styles.modalTabContent}>
            <label>
              History Mode:
              <Select
                value={stateData.historyMode || 'retain'}
                onChange={(v) => updateStateData({ historyMode: v as HistoryMode })}
                options={[
                  { value: 'retain', label: 'Retain (keep history)' },
                  { value: 'clear', label: 'Clear (start fresh)' },
                  // `spawn` isolates nothing: the runtime runs it as `retain`. Offered only to a state that has it.
                  ...(stateData.historyMode === 'spawn' ? [{ value: 'spawn', label: 'Spawn (runs as Retain)' }] : []),
                ]}
              />
            </label>

            <label>
              Error Transition:
              <Select
                value={stateData.errorTransition || ''}
                onChange={(v) => updateStateData({ errorTransition: v || undefined })}
                options={[
                  { value: '', label: 'None (stop on error)' },
                  ...existingStates.map((s) => ({ value: s, label: s })),
                ]}
              />
            </label>

            <label>
              Max Retries:
              <input
                type="number"
                value={stateData.maxRetries ?? ''}
                onChange={(e) =>
                  updateStateData({
                    maxRetries: e.target.value ? parseInt(e.target.value, 10) : undefined,
                  })
                }
                min={0}
                placeholder="0"
              />
            </label>

            <label>
              Timeout (ms):
              <input
                type="number"
                value={stateData.timeout ?? ''}
                onChange={(e) =>
                  updateStateData({
                    timeout: e.target.value ? parseInt(e.target.value, 10) : undefined,
                  })
                }
                min={0}
                placeholder="No timeout"
              />
            </label>
          </div>
        )}

        {/* Action buttons */}
        <div className={styles.modalActions}>
          <button onClick={() => void handleSave()} className={styles.primaryButton} disabled={saving}>
            {saving ? 'Updating…' : 'Update'}
          </button>
          <button onClick={onClose} disabled={saving}>Cancel</button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
