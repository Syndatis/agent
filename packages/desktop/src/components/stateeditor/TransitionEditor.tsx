import type { TransitionConfig } from '@syndatis-agent/core/types';
import React, { useState } from 'react';

import Select from '../Select';
import styles from '../StateEditor.module.css';

import { useEditableList } from './useEditableList';

interface TransitionEditorProps {
  transitions: TransitionConfig[];
  onChange: (transitions: TransitionConfig[]) => void;
  existingStates: string[];
  showConditions?: boolean;
}

export const TransitionEditor: React.FC<TransitionEditorProps> = ({
  transitions,
  onChange,
  existingStates,
  showConditions = false,
}) => {
  const list = useEditableList(transitions, onChange);

  const addTransition = () =>
    list.add({
      name: `transition_${transitions.length + 1}`,
      target: existingStates[0] || '',
      llmVisible: true,
    });

  const addParameterMapping = (index: number, sourceParam: string, targetParam: string) => {
    if (!sourceParam.trim() || !targetParam.trim()) return;
    const mappings = { ...(transitions[index].parameterMappings || {}), [targetParam]: sourceParam };
    list.update(index, { parameterMappings: mappings });
  };

  const removeParameterMapping = (index: number, targetParam: string) => {
    const mappings = { ...transitions[index].parameterMappings };
    delete mappings[targetParam];
    list.update(index, {
      parameterMappings: Object.keys(mappings).length > 0 ? mappings : undefined,
    });
  };

  return (
    <div className={styles.transitionEditor}>
      <label className={styles.transitionEditorLabel}>
        Transitions
        <button type="button" onClick={addTransition} className={styles.addButton}>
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
              onClick={() => list.toggle(index)}
            >
              <span className={styles.expandToggle}>
                {list.expanded === index ? '▼' : '▶'}
              </span>
              <span className={styles.transitionName}>{transition.name}</span>
              <span className={styles.transitionArrow}>→</span>
              <span className={styles.transitionTarget}>{transition.target || '(none)'}</span>
              {transition.llmVisible && <span className={styles.llmBadge}>LLM</span>}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  list.remove(index);
                }}
                className={styles.removeButton}
                aria-label={`Remove transition ${transition.name}`}
                title="Remove transition"
              >
                &times;
              </button>
            </div>

            {list.expanded === index && (
              <div className={styles.transitionDetails}>
                <label>
                  Name (tool name if LLM visible):
                  <input
                    type="text"
                    value={transition.name}
                    onChange={(e) => list.update(index, { name: e.target.value })}
                    placeholder="transition_name"
                  />
                </label>

                <label>
                  Target State:
                  <Select
                    value={transition.target}
                    onChange={(v) => list.update(index, { target: v })}
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    emptyLabel="No states defined"
                  />
                </label>

                <label>
                  Description:
                  <input
                    type="text"
                    value={transition.description || ''}
                    onChange={(e) =>
                      list.update(index, { description: e.target.value || undefined })
                    }
                    placeholder="Description shown to LLM"
                  />
                </label>

                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={transition.llmVisible ?? true}
                    onChange={(e) => list.update(index, { llmVisible: e.target.checked })}
                  />
                  Visible to LLM (as transition tool)
                </label>

                {showConditions && (
                  <label>
                    Condition (JavaScript expression):
                    <textarea
                      value={transition.condition || ''}
                      onChange={(e) =>
                        list.update(index, { condition: e.target.value || undefined })
                      }
                      placeholder="result.exitCode === 0"
                      rows={2}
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
                    onClick={() => list.toggleFlag(index)}
                  >
                    {list.flag(index) ? '▼' : '▶'} Parameter Mappings
                    {transition.parameterMappings &&
                      Object.keys(transition.parameterMappings).length > 0 && (
                        <span className={styles.badge}>
                          {Object.keys(transition.parameterMappings).length}
                        </span>
                      )}
                  </button>

                  {list.flag(index) && (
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
                                className={styles.removeButton}
                              >
                                &times;
                              </button>
                            </div>
                          )
                        )}

                      <ParameterMappingInput
                        onAdd={(source, target) => addParameterMapping(index, source, target)}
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
}> = ({ onAdd }) => {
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
      />
      <span className={styles.mappingArrow}>→</span>
      <input
        type="text"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
        placeholder="Target param"
      />
      <button
        type="button"
        onClick={handleAdd}
        disabled={!source.trim() || !target.trim()}
      >
        Add
      </button>
    </div>
  );
};

