import type {
  Provider as WorkflowProvider,
  RestApiProvider,
  ExecutableProvider,
  ExpressionProvider,
} from '@syndatis-agent/core/types/provider';
import React, { useState, useCallback } from 'react';


import Select from '../Select';
import styles from '../StateEditor.module.css';

interface ProviderEditorProps {
  provider?: WorkflowProvider;
  onChange: (provider: WorkflowProvider) => void;
  label?: string;
  disabled?: boolean;
  allowTrusted?: boolean;
}

/**
 * Default providers for each type.
 */
const DEFAULT_PROVIDERS: Record<'rest' | 'executable' | 'expression', WorkflowProvider> = {
  rest: {
    type: 'rest',
    url: 'https://api.example.com/${endpoint}',
    method: 'GET',
  },
  executable: {
    type: 'executable',
    command: 'echo',
    args: ['Hello, World!'],
    outputParser: 'text',
  },
  expression: {
    type: 'expression',
    expression: 'params.get("items") || []',
  },
};

export const ProviderEditor: React.FC<ProviderEditorProps> = ({
  provider,
  onChange,
  label = 'Provider',
  disabled = false,
  allowTrusted = false,
}) => {
  const [showHeaders, setShowHeaders] = useState(false);
  const [showEnv, setShowEnv] = useState(false);
  const [newHeaderKey, setNewHeaderKey] = useState('');
  const [newHeaderValue, setNewHeaderValue] = useState('');
  const [newEnvKey, setNewEnvKey] = useState('');
  const [newEnvValue, setNewEnvValue] = useState('');

  const currentType = provider?.type || 'expression';

  const handleTypeChange = useCallback(
    (newType: 'rest' | 'executable' | 'expression') => {
      if (disabled) return;
      onChange(DEFAULT_PROVIDERS[newType]);
    },
    [onChange, disabled]
  );

  const updateProvider = useCallback(
    <T extends WorkflowProvider>(updates: Partial<T>) => {
      if (disabled || !provider) return;
      onChange({ ...provider, ...updates } as WorkflowProvider);
    },
    [provider, onChange, disabled]
  );

  // REST API provider handlers
  const addHeader = useCallback(() => {
    if (!newHeaderKey.trim() || disabled || provider?.type !== 'rest') return;
    const headers = { ...(provider.headers || {}), [newHeaderKey]: newHeaderValue };
    updateProvider<RestApiProvider>({ headers });
    setNewHeaderKey('');
    setNewHeaderValue('');
  }, [newHeaderKey, newHeaderValue, provider, updateProvider, disabled]);

  const removeHeader = useCallback(
    (key: string) => {
      if (disabled || provider?.type !== 'rest') return;
      const headers = { ...provider.headers };
      delete headers[key];
      updateProvider<RestApiProvider>({ headers: Object.keys(headers).length > 0 ? headers : undefined });
    },
    [provider, updateProvider, disabled]
  );

  // Executable provider handlers
  const addEnvVar = useCallback(() => {
    if (!newEnvKey.trim() || disabled || provider?.type !== 'executable') return;
    const env = { ...(provider.env || {}), [newEnvKey]: newEnvValue };
    updateProvider<ExecutableProvider>({ env });
    setNewEnvKey('');
    setNewEnvValue('');
  }, [newEnvKey, newEnvValue, provider, updateProvider, disabled]);

  const removeEnvVar = useCallback(
    (key: string) => {
      if (disabled || provider?.type !== 'executable') return;
      const env = { ...provider.env };
      delete env[key];
      updateProvider<ExecutableProvider>({ env: Object.keys(env).length > 0 ? env : undefined });
    },
    [provider, updateProvider, disabled]
  );

  const handleArgsChange = useCallback(
    (argsStr: string) => {
      if (provider?.type !== 'executable') return;
      // Split by commas, but preserve quoted strings
      const args = argsStr
        .split(',')
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      updateProvider<ExecutableProvider>({ args: args.length > 0 ? args : undefined });
    },
    [provider, updateProvider]
  );

  return (
    <div className={styles.providerEditor}>
      <label className={styles.providerLabel}>{label}</label>

      {/* Provider type selector */}
      <div className={styles.providerTypeSelector}>
        <button
          type="button"
          className={`${styles.typeButton} ${currentType === 'expression' ? styles.active : ''}`}
          onClick={() => handleTypeChange('expression')}
          disabled={disabled}
        >
          Expression
        </button>
        <button
          type="button"
          className={`${styles.typeButton} ${currentType === 'executable' ? styles.active : ''}`}
          onClick={() => handleTypeChange('executable')}
          disabled={disabled}
        >
          Executable
        </button>
        <button
          type="button"
          className={`${styles.typeButton} ${currentType === 'rest' ? styles.active : ''}`}
          onClick={() => handleTypeChange('rest')}
          disabled={disabled}
        >
          REST API
        </button>
      </div>

      {/* Expression provider editor */}
      {provider?.type === 'expression' && (
        <div className={styles.expressionProvider}>
          <label>
            Expression:
            <textarea
              value={provider.expression}
              onChange={(e) => updateProvider<ExpressionProvider>({ expression: e.target.value })}
              placeholder="JavaScript expression with access to params"
              rows={3}
              disabled={disabled}
            />
          </label>
          <div className={styles.helpText}>
            Expression has access to: <code>params.get('name')</code>, <code>params.has('name')</code>,{' '}
            <code>params.keys()</code>
          </div>
          {allowTrusted && (
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={provider.trusted || false}
                onChange={(e) => updateProvider<ExpressionProvider>({ trusted: e.target.checked })}
                disabled={disabled}
              />
              Trusted mode (full Node.js access - security risk!)
            </label>
          )}
        </div>
      )}

      {/* Executable provider editor */}
      {provider?.type === 'executable' && (
        <div className={styles.executableProvider}>
          <label>
            Command:
            <input
              type="text"
              value={provider.command}
              onChange={(e) => updateProvider<ExecutableProvider>({ command: e.target.value })}
              placeholder="Command to execute"
              disabled={disabled}
            />
          </label>

          <label>
            Arguments (comma-separated):
            <input
              type="text"
              value={provider.args?.join(', ') || ''}
              onChange={(e) => handleArgsChange(e.target.value)}
              placeholder="arg1, arg2, arg3"
              disabled={disabled}
            />
          </label>

          <label>
            Working Directory:
            <input
              type="text"
              value={provider.workingDirectory || ''}
              onChange={(e) =>
                updateProvider<ExecutableProvider>({
                  workingDirectory: e.target.value || undefined,
                })
              }
              placeholder="${workdir} or /path/to/directory"
              disabled={disabled}
            />
          </label>

          <label>
            Output Parser:
            <Select
              value={provider.outputParser || 'text'}
              onChange={(v) =>
                updateProvider<ExecutableProvider>({
                  outputParser: v as 'json' | 'lines' | 'text',
                })
              }
              options={[
                { value: 'text', label: 'Text (raw output)' },
                { value: 'json', label: 'JSON (parse as object)' },
                { value: 'lines', label: 'Lines (array of strings)' },
              ]}
              disabled={disabled}
            />
          </label>

          <label>
            Timeout (ms):
            <input
              type="number"
              value={provider.timeout || ''}
              onChange={(e) =>
                updateProvider<ExecutableProvider>({
                  timeout: e.target.value ? parseInt(e.target.value, 10) : undefined,
                })
              }
              placeholder="30000"
              disabled={disabled}
            />
          </label>

          {/* Environment variables */}
          <div className={styles.collapsibleSection}>
            <button
              type="button"
              className={styles.collapseToggle}
              onClick={() => setShowEnv(!showEnv)}
            >
              {showEnv ? '▼' : '▶'} Environment Variables
              {provider.env && Object.keys(provider.env).length > 0 && (
                <span className={styles.badge}>{Object.keys(provider.env).length}</span>
              )}
            </button>

            {showEnv && (
              <div className={styles.keyValueSection}>
                {provider.env &&
                  Object.entries(provider.env).map(([key, value]) => (
                    <div key={key} className={styles.keyValueRow}>
                      <span className={styles.key}>{key}</span>
                      <span className={styles.value}>{value}</span>
                      <button
                        type="button"
                        onClick={() => removeEnvVar(key)}
                        disabled={disabled}
                        className={styles.removeButton}
                      >
                        &times;
                      </button>
                    </div>
                  ))}
                <div className={styles.addKeyValue}>
                  <input
                    type="text"
                    value={newEnvKey}
                    onChange={(e) => setNewEnvKey(e.target.value)}
                    placeholder="KEY"
                    disabled={disabled}
                  />
                  <input
                    type="text"
                    value={newEnvValue}
                    onChange={(e) => setNewEnvValue(e.target.value)}
                    placeholder="value"
                    disabled={disabled}
                  />
                  <button type="button" onClick={addEnvVar} disabled={disabled || !newEnvKey.trim()}>
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* REST API provider editor */}
      {provider?.type === 'rest' && (
        <div className={styles.restProvider}>
          <label>
            Method:
            <Select
              value={provider.method}
              onChange={(v) =>
                updateProvider<RestApiProvider>({
                  method: v as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
                })
              }
              options={[
                { value: 'GET', label: 'GET' },
                { value: 'POST', label: 'POST' },
                { value: 'PUT', label: 'PUT' },
                { value: 'DELETE', label: 'DELETE' },
                { value: 'PATCH', label: 'PATCH' },
              ]}
              disabled={disabled}
            />
          </label>

          <label>
            URL:
            <input
              type="text"
              value={provider.url}
              onChange={(e) => updateProvider<RestApiProvider>({ url: e.target.value })}
              placeholder="https://api.example.com/${endpoint}"
              disabled={disabled}
            />
          </label>

          <label>
            Response Mapping (JSONPath):
            <input
              type="text"
              value={provider.responseMapping || ''}
              onChange={(e) =>
                updateProvider<RestApiProvider>({
                  responseMapping: e.target.value || undefined,
                })
              }
              placeholder="$.data.items"
              disabled={disabled}
            />
          </label>

          <label>
            Timeout (ms):
            <input
              type="number"
              value={provider.timeout || ''}
              onChange={(e) =>
                updateProvider<RestApiProvider>({
                  timeout: e.target.value ? parseInt(e.target.value, 10) : undefined,
                })
              }
              placeholder="30000"
              disabled={disabled}
            />
          </label>

          {/* Request body for POST/PUT/PATCH */}
          {(provider.method === 'POST' || provider.method === 'PUT' || provider.method === 'PATCH') && (
            <label>
              Request Body (JSON):
              <textarea
                value={provider.body ? JSON.stringify(provider.body, null, 2) : ''}
                onChange={(e) => {
                  try {
                    const body = e.target.value ? JSON.parse(e.target.value) : undefined;
                    updateProvider<RestApiProvider>({ body });
                  } catch {
                    // Invalid JSON, ignore
                  }
                }}
                placeholder='{"key": "${value}"}'
                rows={4}
                disabled={disabled}
              />
            </label>
          )}

          {/* Headers */}
          <div className={styles.collapsibleSection}>
            <button
              type="button"
              className={styles.collapseToggle}
              onClick={() => setShowHeaders(!showHeaders)}
            >
              {showHeaders ? '▼' : '▶'} Headers
              {provider.headers && Object.keys(provider.headers).length > 0 && (
                <span className={styles.badge}>{Object.keys(provider.headers).length}</span>
              )}
            </button>

            {showHeaders && (
              <div className={styles.keyValueSection}>
                {provider.headers &&
                  Object.entries(provider.headers).map(([key, value]) => (
                    <div key={key} className={styles.keyValueRow}>
                      <span className={styles.key}>{key}</span>
                      <span className={styles.value}>{value}</span>
                      <button
                        type="button"
                        onClick={() => removeHeader(key)}
                        disabled={disabled}
                        className={styles.removeButton}
                      >
                        &times;
                      </button>
                    </div>
                  ))}
                <div className={styles.addKeyValue}>
                  <input
                    type="text"
                    value={newHeaderKey}
                    onChange={(e) => setNewHeaderKey(e.target.value)}
                    placeholder="Header-Name"
                    disabled={disabled}
                  />
                  <input
                    type="text"
                    value={newHeaderValue}
                    onChange={(e) => setNewHeaderValue(e.target.value)}
                    placeholder="value"
                    disabled={disabled}
                  />
                  <button
                    type="button"
                    onClick={addHeader}
                    disabled={disabled || !newHeaderKey.trim()}
                  >
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ProviderEditor;
