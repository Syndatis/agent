import type { HumanOption, HumanInputParam } from '@syndatis-agent/core/types';
import React, { useState, useCallback } from 'react';


import Select from '../Select';
import styles from '../StateEditor.module.css';

interface HumanOptionEditorProps {
  options: HumanOption[];
  onChange: (options: HumanOption[]) => void;
  existingStates: string[];
  disabled?: boolean;
}

export const HumanOptionEditor: React.FC<HumanOptionEditorProps> = ({
  options,
  onChange,
  existingStates,
  disabled = false,
}) => {
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);

  const addOption = useCallback(() => {
    if (disabled) return;
    const newOption: HumanOption = {
      name: `option_${options.length + 1}`,
      label: `Option ${options.length + 1}`,
      transition: existingStates[0] || '',
    };
    onChange([...options, newOption]);
    setExpandedIndex(options.length);
  }, [options, existingStates, onChange, disabled]);

  const updateOption = useCallback(
    (index: number, updates: Partial<HumanOption>) => {
      if (disabled) return;
      const updated = options.map((o, i) => (i === index ? { ...o, ...updates } : o));
      onChange(updated);
    },
    [options, onChange, disabled]
  );

  const removeOption = useCallback(
    (index: number) => {
      if (disabled) return;
      onChange(options.filter((_, i) => i !== index));
      if (expandedIndex === index) {
        setExpandedIndex(null);
      }
    },
    [options, expandedIndex, onChange, disabled]
  );

  const addParam = useCallback(
    (optionIndex: number) => {
      if (disabled) return;
      const option = options[optionIndex];
      const newParam: HumanInputParam = {
        name: `param_${(option.requiredParams?.length || 0) + 1}`,
        type: 'string',
        label: `Parameter ${(option.requiredParams?.length || 0) + 1}`,
        required: true,
      };
      updateOption(optionIndex, {
        requiredParams: [...(option.requiredParams || []), newParam],
      });
    },
    [options, updateOption, disabled]
  );

  const updateParam = useCallback(
    (optionIndex: number, paramIndex: number, updates: Partial<HumanInputParam>) => {
      if (disabled) return;
      const option = options[optionIndex];
      const params = option.requiredParams?.map((p, i) =>
        i === paramIndex ? { ...p, ...updates } : p
      );
      updateOption(optionIndex, { requiredParams: params });
    },
    [options, updateOption, disabled]
  );

  const removeParam = useCallback(
    (optionIndex: number, paramIndex: number) => {
      if (disabled) return;
      const option = options[optionIndex];
      const params = option.requiredParams?.filter((_, i) => i !== paramIndex);
      updateOption(optionIndex, {
        requiredParams: params && params.length > 0 ? params : undefined,
      });
    },
    [options, updateOption, disabled]
  );

  return (
    <div className={styles.humanOptionEditor}>
      <label className={styles.optionEditorLabel}>
        Human Options
        <button
          type="button"
          onClick={addOption}
          disabled={disabled}
          className={styles.addButton}
        >
          + Add Option
        </button>
      </label>

      {options.length === 0 && <div className={styles.noItems}>No options defined</div>}

      <div className={styles.optionList}>
        {options.map((option, index) => (
          <div key={index} className={styles.optionItem}>
            <div
              className={styles.optionHeader}
              onClick={() => setExpandedIndex(expandedIndex === index ? null : index)}
            >
              <span className={styles.expandToggle}>
                {expandedIndex === index ? '▼' : '▶'}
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
                  removeOption(index);
                }}
                disabled={disabled}
                className={styles.removeButton}
              >
                &times;
              </button>
            </div>

            {expandedIndex === index && (
              <div className={styles.optionDetails}>
                <label>
                  Name (unique identifier):
                  <input
                    type="text"
                    value={option.name}
                    onChange={(e) => updateOption(index, { name: e.target.value })}
                    placeholder="option_name"
                    disabled={disabled}
                  />
                </label>

                <label>
                  Label (shown to user):
                  <input
                    type="text"
                    value={option.label}
                    onChange={(e) => updateOption(index, { label: e.target.value })}
                    placeholder="Button Label"
                    disabled={disabled}
                  />
                </label>

                <label>
                  Description:
                  <input
                    type="text"
                    value={option.description || ''}
                    onChange={(e) =>
                      updateOption(index, { description: e.target.value || undefined })
                    }
                    placeholder="Optional description"
                    disabled={disabled}
                  />
                </label>

                <label>
                  Target State:
                  <Select
                    value={option.transition}
                    onChange={(v) => updateOption(index, { transition: v })}
                    options={existingStates.map((s) => ({ value: s, label: s }))}
                    placeholder="Select target state"
                    disabled={disabled}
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
                      disabled={disabled}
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
                        disabled={disabled}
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
                          disabled={disabled}
                        />
                      </div>
                      <input
                        type="text"
                        value={param.label}
                        onChange={(e) =>
                          updateParam(index, paramIndex, { label: e.target.value })
                        }
                        placeholder="Display Label"
                        disabled={disabled}
                        className={styles.paramLabel}
                      />
                      <label className={styles.paramRequired}>
                        <input
                          type="checkbox"
                          checked={param.required ?? true}
                          onChange={(e) =>
                            updateParam(index, paramIndex, { required: e.target.checked })
                          }
                          disabled={disabled}
                        />
                        Req
                      </label>
                      <button
                        type="button"
                        onClick={() => removeParam(index, paramIndex)}
                        disabled={disabled}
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

export default HumanOptionEditor;
