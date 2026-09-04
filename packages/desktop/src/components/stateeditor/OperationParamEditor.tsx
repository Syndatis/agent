import type { OperationParam } from '@syndatis-agent/core/types';
import React, { useState, useCallback } from 'react';


import Select from '../Select';
import styles from '../StateEditor.module.css';

interface OperationParamEditorProps {
  params: OperationParam[];
  onChange: (params: OperationParam[]) => void;
  disabled?: boolean;
}

export const OperationParamEditor: React.FC<OperationParamEditorProps> = ({
  params,
  onChange,
  disabled = false,
}) => {
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);

  const addParam = useCallback(() => {
    if (disabled) return;
    const newParam: OperationParam = {
      name: `param_${params.length + 1}`,
      type: 'string',
      description: '',
      required: true,
    };
    onChange([...params, newParam]);
    setExpandedIndex(params.length);
  }, [params, onChange, disabled]);

  const updateParam = useCallback(
    (index: number, updates: Partial<OperationParam>) => {
      if (disabled) return;
      const updated = params.map((p, i) => (i === index ? { ...p, ...updates } : p));
      onChange(updated);
    },
    [params, onChange, disabled]
  );

  const removeParam = useCallback(
    (index: number) => {
      if (disabled) return;
      onChange(params.filter((_, i) => i !== index));
      if (expandedIndex === index) {
        setExpandedIndex(null);
      }
    },
    [params, expandedIndex, onChange, disabled]
  );

  const moveParam = useCallback(
    (index: number, direction: 'up' | 'down') => {
      if (disabled) return;
      const newIndex = direction === 'up' ? index - 1 : index + 1;
      if (newIndex < 0 || newIndex >= params.length) return;

      const updated = [...params];
      [updated[index], updated[newIndex]] = [updated[newIndex], updated[index]];
      onChange(updated);

      if (expandedIndex === index) {
        setExpandedIndex(newIndex);
      } else if (expandedIndex === newIndex) {
        setExpandedIndex(index);
      }
    },
    [params, expandedIndex, onChange, disabled]
  );

  return (
    <div className={styles.operationParamEditor}>
      <label className={styles.paramEditorLabel}>
        Required Parameters
        <button
          type="button"
          onClick={addParam}
          disabled={disabled}
          className={styles.addButton}
        >
          + Add Parameter
        </button>
      </label>

      {params.length === 0 && <div className={styles.noItems}>No parameters defined</div>}

      <div className={styles.paramList}>
        {params.map((param, index) => (
          <div key={index} className={styles.paramItem}>
            <div
              className={styles.paramHeader}
              onClick={() => setExpandedIndex(expandedIndex === index ? null : index)}
            >
              <span className={styles.expandToggle}>
                {expandedIndex === index ? '▼' : '▶'}
              </span>
              <span className={styles.paramName}>{param.name}</span>
              <span className={styles.paramTypeBadge}>{param.type}</span>
              {param.required && <span className={styles.requiredBadge}>required</span>}
              <div className={styles.paramActions}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    moveParam(index, 'up');
                  }}
                  disabled={disabled || index === 0}
                  className={styles.moveButton}
                  title="Move up"
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    moveParam(index, 'down');
                  }}
                  disabled={disabled || index === params.length - 1}
                  className={styles.moveButton}
                  title="Move down"
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeParam(index);
                  }}
                  disabled={disabled}
                  className={styles.removeButton}
                >
                  &times;
                </button>
              </div>
            </div>

            {expandedIndex === index && (
              <div className={styles.paramDetails}>
                <label>
                  Name:
                  <input
                    type="text"
                    value={param.name}
                    onChange={(e) => updateParam(index, { name: e.target.value })}
                    placeholder="parameter_name"
                    disabled={disabled}
                  />
                </label>

                 <label>
                   Type:
                   <Select
                     value={param.type}
                     onChange={(v) => updateParam(index, { type: v as 'string' | 'number' | 'boolean' | 'array' | 'object' })}
                     options={[
                       { value: 'string', label: 'String' },
                       { value: 'number', label: 'Number' },
                       { value: 'boolean', label: 'Boolean' },
                       { value: 'array', label: 'Array' },
                       { value: 'object', label: 'Object' },
                     ]}
                     disabled={disabled}
                   />
                 </label>

                <label>
                  Description (shown to LLM):
                  <textarea
                    value={param.description}
                    onChange={(e) => updateParam(index, { description: e.target.value })}
                    placeholder="Describe what this parameter should contain"
                    rows={2}
                    disabled={disabled}
                  />
                </label>

                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={param.required}
                    onChange={(e) => updateParam(index, { required: e.target.checked })}
                    disabled={disabled}
                  />
                  Required
                </label>

                <label>
                  Validation Expression (optional):
                  <textarea
                    value={param.validation || ''}
                    onChange={(e) =>
                      updateParam(index, { validation: e.target.value || undefined })
                    }
                    placeholder="value.length > 0 && value.length < 1000"
                    rows={2}
                    disabled={disabled}
                  />
                  <div className={styles.helpText}>
                    JavaScript expression with access to <code>value</code>. Returns true if valid.
                  </div>
                </label>
              </div>
            )}
          </div>
        ))}
      </div>

      {params.length > 0 && (
        <div className={styles.paramSummary}>
          <strong>Tool signature:</strong>{' '}
          <code>
            {params
              .filter((p) => p.required)
              .map((p) => p.name)
              .join(', ')}
            {params.some((p) => !p.required) && (
              <>
                {params.filter((p) => p.required).length > 0 && ', '}[
                {params
                  .filter((p) => !p.required)
                  .map((p) => p.name)
                  .join(', ')}
                ]
              </>
            )}
          </code>
        </div>
      )}
    </div>
  );
};

export default OperationParamEditor;
