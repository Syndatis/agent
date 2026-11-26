import type { OperationParam } from '@syndatis-agent/core/types';
import React from 'react';

import Select from '../Select';
import styles from '../StateEditor.module.css';

import { useEditableList } from './useEditableList';

interface OperationParamEditorProps {
  params: OperationParam[];
  onChange: (params: OperationParam[]) => void;
}

export const OperationParamEditor: React.FC<OperationParamEditorProps> = ({ params, onChange }) => {
  const list = useEditableList(params, onChange);

  const addParam = () =>
    list.add({
      name: `param_${params.length + 1}`,
      type: 'string',
      description: '',
      required: true,
    });

  return (
    <div className={styles.operationParamEditor}>
      <label className={styles.paramEditorLabel}>
        Required Parameters
        <button type="button" onClick={addParam} className={styles.addButton}>
          + Add Parameter
        </button>
      </label>

      {params.length === 0 && <div className={styles.noItems}>No parameters defined</div>}

      <div className={styles.paramList}>
        {params.map((param, index) => (
          <div key={index} className={styles.paramItem}>
            <div
              className={styles.paramHeader}
              onClick={() => list.toggle(index)}
            >
              <span className={styles.expandToggle}>
                {list.expanded === index ? '▼' : '▶'}
              </span>
              <span className={styles.paramName}>{param.name}</span>
              <span className={styles.paramTypeBadge}>{param.type}</span>
              {param.required && <span className={styles.requiredBadge}>required</span>}
              <div className={styles.paramActions}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    list.move(index, -1);
                  }}
                  disabled={index === 0}
                  className={styles.moveButton}
                  title="Move up"
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    list.move(index, 1);
                  }}
                  disabled={index === params.length - 1}
                  className={styles.moveButton}
                  title="Move down"
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    list.remove(index);
                  }}
                  className={styles.removeButton}
                  aria-label={`Remove parameter ${param.name}`}
                  title="Remove parameter"
                >
                  &times;
                </button>
              </div>
            </div>

            {list.expanded === index && (
              <div className={styles.paramDetails}>
                <label>
                  Name:
                  <input
                    type="text"
                    value={param.name}
                    onChange={(e) => list.update(index, { name: e.target.value })}
                    placeholder="parameter_name"
                  />
                </label>

                <label>
                  Type:
                  <Select
                    value={param.type}
                    onChange={(v) => list.update(index, { type: v as 'string' | 'number' | 'boolean' | 'array' | 'object' })}
                    options={[
                      { value: 'string', label: 'String' },
                      { value: 'number', label: 'Number' },
                      { value: 'boolean', label: 'Boolean' },
                      { value: 'array', label: 'Array' },
                      { value: 'object', label: 'Object' },
                    ]}
                  />
                </label>

                <label>
                  Description (shown to LLM):
                  <textarea
                    value={param.description}
                    onChange={(e) => list.update(index, { description: e.target.value })}
                    placeholder="Describe what this parameter should contain"
                    rows={2}
                  />
                </label>

                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={param.required}
                    onChange={(e) => list.update(index, { required: e.target.checked })}
                  />
                  Required
                </label>

                <label>
                  Validation Expression (optional):
                  <textarea
                    value={param.validation || ''}
                    onChange={(e) =>
                      list.update(index, { validation: e.target.value || undefined })
                    }
                    placeholder="value.length > 0 && value.length < 1000"
                    rows={2}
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

