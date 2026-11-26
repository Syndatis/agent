import type { HumanOption, HumanInputParam } from '@syndatis-agent/core/types';
import React from 'react';

import Select from '../Select';
import styles from '../StateEditor.module.css';

import { useEditableList } from './useEditableList';

interface HumanOptionEditorProps {
  options: HumanOption[];
  onChange: (options: HumanOption[]) => void;
  existingStates: string[];
}

export const HumanOptionEditor: React.FC<HumanOptionEditorProps> = ({
  options,
  onChange,
  existingStates,
}) => {
  const list = useEditableList(options, onChange);

  const addOption = () =>
    list.add({
      name: `option_${options.length + 1}`,
      label: `Option ${options.length + 1}`,
      transition: existingStates[0] || '',
    });

  const addParam = (optionIndex: number) => {
    const option = options[optionIndex];
    const newParam: HumanInputParam = {
      name: `param_${(option.requiredParams?.length || 0) + 1}`,
      type: 'string',
      label: `Parameter ${(option.requiredParams?.length || 0) + 1}`,
      required: true,
    };
    list.update(optionIndex, {
      requiredParams: [...(option.requiredParams || []), newParam],
    });
  };

  const updateParam = (optionIndex: number, paramIndex: number, updates: Partial<HumanInputParam>) => {
    const params = options[optionIndex].requiredParams?.map((p, i) =>
      i === paramIndex ? { ...p, ...updates } : p
    );
    list.update(optionIndex, { requiredParams: params });
  };

  const removeParam = (optionIndex: number, paramIndex: number) => {
    const params = options[optionIndex].requiredParams?.filter((_, i) => i !== paramIndex);
    list.update(optionIndex, {
      requiredParams: params && params.length > 0 ? params : undefined,
    });
  };

  return (
    <div className={styles.humanOptionEditor}>
      <label className={styles.optionEditorLabel}>
        Human Options
        <button type="button" onClick={addOption} className={styles.addButton}>
          + Add Option
        </button>
      </label>

      {options.length === 0 && <div className={styles.noItems}>No options defined</div>}

      <div className={styles.optionList}>
        {options.map((option, index) => (
          <div key={index} className={styles.optionItem}>
            <div
              className={styles.optionHeader}
              onClick={() => list.toggle(index)}
            >
              <span className={styles.expandToggle}>
                {list.expanded === index ? '▼' : '▶'}
              </span>
              <span className={styles.optionLabel}>{option.label}</span>
              <span className={styles.optionArrow}>→</span>
              <span className={styles.optionTransition}>{option.transition || '(none)'}</span>
              {option.requiredParams && option.requiredParams.length > 0 && (
                <span className={styles.paramBadge}>{option.requiredParams.length} params</span>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  list.remove(index);
                }}
                className={styles.removeButton}
                aria-label={`Remove option ${option.label}`}
                title="Remove option"
              >
                &times;
              </button>
            </div>

            {list.expanded === index && (
              <div className={styles.optionDetails}>
                <label>
                  Name (unique identifier):
                  <input
                    type="text"
                    value={option.name}
                    onChange={(e) => list.update(index, { name: e.target.value })}
                    placeholder="option_name"
                  />
                </label>

                <label>
                  Label (shown to user):
                  <input
                    type="text"
                    value={option.label}
                    onChange={(e) => list.update(index, { label: e.target.value })}
                    placeholder="Button Label"
                  />
                </label>

                <label>
                  Description:
                  <input
                    type="text"
                    value={option.description || ''}
                    onChange={(e) =>
                      list.update(index, { description: e.target.value || undefined })
                    }
                    placeholder="Optional description"
                  />
                </label>

                <label>
                  Target State:
                  <Select
                    value={option.transition}
                    onChange={(v) => list.update(index, { transition: v })}
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    emptyLabel="No states defined"
                  />
                </label>

                {/* Required parameters */}
                <div className={styles.requiredParams}>
                  <div className={styles.requiredParamsHeader}>
                    <span>Required Parameters</span>
                    <button
                      type="button"
                      onClick={() => addParam(index)}
                      className={styles.addButton}
                    >
                      + Add Param
                    </button>
                  </div>

                  {(!option.requiredParams || option.requiredParams.length === 0) && (
                    <div className={styles.noItems}>No parameters required</div>
                  )}

                  {option.requiredParams?.map((param, paramIndex) => (
                    <div key={paramIndex} className={styles.paramRow}>
                      <input
                        type="text"
                        value={param.name}
                        onChange={(e) =>
                          updateParam(index, paramIndex, { name: e.target.value })
                        }
                        placeholder="param_name"
                        className={styles.paramName}
                      />
                      <div className={styles.paramType}>
                        <Select
                          value={param.type}
                          onChange={(v) =>
                            updateParam(index, paramIndex, { type: v as HumanInputParam['type'] })
                          }
                          options={[
                            { value: 'string', label: 'String' },
                            { value: 'number', label: 'Number' },
                            { value: 'boolean', label: 'Boolean' },
                            { value: 'text', label: 'Text (multiline)' },
                          ]}
                        />
                      </div>
                      <input
                        type="text"
                        value={param.label}
                        onChange={(e) =>
                          updateParam(index, paramIndex, { label: e.target.value })
                        }
                        placeholder="Display Label"
                        className={styles.paramLabel}
                      />
                      <label className={styles.paramRequired}>
                        <input
                          type="checkbox"
                          checked={param.required ?? true}
                          onChange={(e) =>
                            updateParam(index, paramIndex, { required: e.target.checked })
                          }
                        />
                        Req
                      </label>
                      <button
                        type="button"
                        onClick={() => removeParam(index, paramIndex)}
                        className={styles.removeButton}
                      >
                        &times;
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

