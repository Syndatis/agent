import type { TransitionConfig } from '@syndatis-agent/core/types';
import React, { useState, useCallback } from 'react';


import Select from '../Select';
import styles from '../StateEditor.module.css';

interface TransitionEditorProps {
  transitions: TransitionConfig[];
  onChange: (transitions: TransitionConfig[]) => void;
  existingStates: string[];
  showConditions?: boolean;
  disabled?: boolean;
}

export const TransitionEditor: React.FC<TransitionEditorProps> = ({
  transitions,
  onChange,
  existingStates,
  showConditions = false,
  disabled = false,
}) => {
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const [showMappings, setShowMappings] = useState<Record<number, boolean>>({});

  const addTransition = useCallback(() => {
    if (disabled) return;
    const newTransition: TransitionConfig = {
      name: `transition_${transitions.length + 1}`,
      target: existingStates[0] || '',
      llmVisible: true,
    };
    onChange([...transitions, newTransition]);
    setExpandedIndex(transitions.length);
  }, [transitions, existingStates, onChange, disabled]);

  const updateTransition = useCallback(
    (index: number, updates: Partial<TransitionConfig>) => {
      if (disabled) return;
      const updated = transitions.map((t, i) => (i === index ? { ...t, ...updates } : t));
      onChange(updated);
    },
    [transitions, onChange, disabled]
  );

  const removeTransition = useCallback(
    (index: number) => {
      if (disabled) return;
      onChange(transitions.filter((_, i) => i !== index));
      if (expandedIndex === index) {
        setExpandedIndex(null);
      }
    },
    [transitions, expandedIndex, onChange, disabled]
  );

  const addParameterMapping = useCallback(
    (index: number, sourceParam: string, targetParam: string) => {
      if (disabled || !sourceParam.trim() || !targetParam.trim()) return;
      const transition = transitions[index];
      const mappings = { ...(transition.parameterMappings || {}), [targetParam]: sourceParam };
      updateTransition(index, { parameterMappings: mappings });
    },
    [transitions, updateTransition, disabled]
  );

  const removeParameterMapping = useCallback(
    (index: number, targetParam: string) => {
      if (disabled) return;
      const transition = transitions[index];
      const mappings = { ...transition.parameterMappings };
      delete mappings[targetParam];
      updateTransition(index, {
        parameterMappings: Object.keys(mappings).length > 0 ? mappings : undefined,
      });
    },
    [transitions, updateTransition, disabled]
  );

  return (
    <div className={styles.transitionEditor}>
      <label className={styles.transitionEditorLabel}>
        Transitions
        <button
          type="button"
          onClick={addTransition}
          disabled={disabled}
          className={styles.addButton}
        >
          + Add Transition
        </button>
      </label>

      {transitions.length === 0 && (
        <div className={styles.noItems}>No transitions defined</div>
      )}

      <div className={styles.transitionList}>
        {transitions.map((transition, index) => (
          <div key={index} className={styles.transitionItem}>
            <div
              className={styles.transitionHeader}
              onClick={() => setExpandedIndex(expandedIndex === index ? null : index)}
            >
              <span className={styles.expandToggle}>
                {expandedIndex === index ? '▼' : '▶'}
              </span>
              <span className={styles.transitionName}>{transition.name}</span>
              <span className={styles.transitionArrow}>→</span>
              <span className={styles.transitionTarget}>{transition.target || '(none)'}</span>
              {transition.llmVisible && <span className={styles.llmBadge}>LLM</span>}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  removeTransition(index);
                }}
                disabled={disabled}
                className={styles.removeButton}
              >
                &times;
              </button>
            </div>

            {expandedIndex === index && (
              <div className={styles.transitionDetails}>
                <label>
                  Name (tool name if LLM visible):
                  <input
                    type="text"
                    value={transition.name}
                    onChange={(e) => updateTransition(index, { name: e.target.value })}
                    placeholder="transition_name"
                    disabled={disabled}
                  />
                </label>

                <label>
                  Target State:
                  <Select
                    value={transition.target}
                    onChange={(v) => updateTransition(index, { target: v })}
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    disabled={disabled}
                    emptyLabel="No states defined"
                  />
                </label>

                <label>
                  Description:
                  <input
                    type="text"
                    value={transition.description || ''}
                    onChange={(e) =>
                      updateTransition(index, { description: e.target.value || undefined })
                    }
                    placeholder="Description shown to LLM"
                    disabled={disabled}
                  />
                </label>

                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={transition.llmVisible ?? true}
                    onChange={(e) => updateTransition(index, { llmVisible: e.target.checked })}
                    disabled={disabled}
                  />
                  Visible to LLM (as transition tool)
                </label>

                {showConditions && (
                  <label>
                    Condition (JavaScript expression):
                    <textarea
                      value={transition.condition || ''}
                      onChange={(e) =>
                        updateTransition(index, { condition: e.target.value || undefined })
                      }
                      placeholder="result.exitCode === 0"
                      rows={2}
                      disabled={disabled}
                    />
                    <div className={styles.helpText}>
                      Has access to <code>result</code> (provider result) and <code>params</code>
                    </div>
                  </label>
                )}

                {/* Parameter mappings */}
                <div className={styles.parameterMappings}>
                  <button
                    type="button"
                    className={styles.collapseToggle}
                    onClick={() =>
                      setShowMappings((prev) => ({ ...prev, [index]: !prev[index] }))
                    }
                  >
                    {showMappings[index] ? '▼' : '▶'} Parameter Mappings
                    {transition.parameterMappings &&
                      Object.keys(transition.parameterMappings).length > 0 && (
                        <span className={styles.badge}>
                          {Object.keys(transition.parameterMappings).length}
                        </span>
                      )}
                  </button>

                  {showMappings[index] && (
                    <div className={styles.mappingsContent}>
                      {transition.parameterMappings &&
                        Object.entries(transition.parameterMappings).map(
                          ([targetParam, sourceParam]) => (
                            <div key={targetParam} className={styles.mappingRow}>
                              <span className={styles.mappingSource}>{sourceParam}</span>
                              <span className={styles.mappingArrow}>→</span>
                              <span className={styles.mappingTarget}>{targetParam}</span>
                              <button
                                type="button"
                                onClick={() => removeParameterMapping(index, targetParam)}
                                disabled={disabled}
                                className={styles.removeButton}
                              >
                                &times;
                              </button>
                            </div>
                          )
                        )}

                      <ParameterMappingInput
                        onAdd={(source, target) => addParameterMapping(index, source, target)}
                        disabled={disabled}
                      />
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

/**
 * Input component for adding parameter mappings.
 */
const ParameterMappingInput: React.FC<{
  onAdd: (sourceParam: string, targetParam: string) => void;
  disabled?: boolean;
}> = ({ onAdd, disabled }) => {
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');

  const handleAdd = () => {
    if (source.trim() && target.trim()) {
      onAdd(source.trim(), target.trim());
      setSource('');
      setTarget('');
    }
  };

  return (
    <div className={styles.addMapping}>
      <input
        type="text"
        value={source}
        onChange={(e) => setSource(e.target.value)}
        placeholder="Source param"
        disabled={disabled}
      />
      <span className={styles.mappingArrow}>→</span>
      <input
        type="text"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
        placeholder="Target param"
        disabled={disabled}
      />
      <button
        type="button"
        onClick={handleAdd}
        disabled={disabled || !source.trim() || !target.trim()}
      >
        Add
      </button>
    </div>
  );
};

export default TransitionEditor;
