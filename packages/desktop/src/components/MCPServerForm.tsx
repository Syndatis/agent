import { SAVED_VALUE_TEXT, showSavedValues, withSavedValues } from '@syndatis-agent/api-client';
import React, { useState, useEffect } from 'react';

import { useReportDirty } from '../hooks/useDiscardGuard';
import type { McpServerConfig } from '../lib/api';
import { TRANSPORT_OPTIONS, formatHeaders, parseHeaders, transportOf } from '../lib/mcp-config';
import { sameValue } from '../lib/same-value';

import { formatArgs, parseArgs, parseEnvLines } from './mcp-args';
import styles from './MCPServerForm.module.css';
import Select from './Select';

export interface MCPServerFormProps {
  server?: McpServerConfig | null;
  onSave: (config: McpServerConfig) => Promise<void>;
  onCancel: () => void;
  onTest?: (config: McpServerConfig) => Promise<{ success: boolean; error?: string; detail?: string }>;
  isLoading?: boolean;
  /** Told whether the form holds edits that are not saved, and false once it closes. */
  onDirtyChange?: (dirty: boolean) => void;
}

/** What tells an edited form from an untouched one: the fields, with args, env and headers as typed. */
function editedState(
  formData: Partial<McpServerConfig>,
  text: { args: string; env: string; headers: string },
): unknown {
  const { args: _args, env: _env, headers: _headers, ...fields } = formData;
  return { fields, ...text };
}

interface FormErrors {
  [key: string]: string;
}

/**
 * A line with its value hidden: `KEY=••••••`, `Name: ••••••`. A value naming
 * `${VAR}` is no secret and stays, and so does a saved value's
 * "(saved value, unchanged)".
 */
function maskValue(line: string, separator: '=' | ':'): string {
  const at = line.indexOf(separator);
  if (at === -1) return line;
  const value = line.slice(at + 1).trim();
  if (!value || value.includes('${') || value === SAVED_VALUE_TEXT) return line;
  return `${line.slice(0, at + 1)}${separator === ':' ? ' ' : ''}••••••`;
}

interface SecretLinesProps extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> {
  value: string;
  onChange: (value: string) => void;
  separator: '=' | ':';
}

/**
 * A textarea of KEY=value or Name: value lines whose values (tokens, often)
 * are hidden until the box has focus, so they are not on screen while it is shared.
 */
const SecretLines: React.FC<SecretLinesProps> = ({ value, onChange, separator, ...rest }) => {
  const [revealed, setRevealed] = useState(false);
  const masked = value.split('\n').map((line) => maskValue(line, separator)).join('\n');
  return (
    <textarea
      {...rest}
      value={revealed ? value : masked}
      readOnly={!revealed}
      onFocus={() => setRevealed(true)}
      onBlur={() => setRevealed(false)}
      onChange={(e) => {
        setRevealed(true);
        onChange(e.target.value);
      }}
    />
  );
};

const MCPServerForm: React.FC<MCPServerFormProps> = ({
  server,
  onSave,
  onCancel,
  onTest,
  isLoading = false,
  onDirtyChange,
}) => {
  const [formData, setFormData] = useState<Partial<McpServerConfig>>({
    name: '',
    type: 'stdio',
    command: '',
    args: [],
    env: {},
    capabilities: {},
    metadata: {},
  });

  const [errors, setErrors] = useState<FormErrors>({});
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; error?: string; detail?: string } | null>(null);
  const [argsString, setArgsString] = useState('');
  const [envString, setEnvString] = useState('');
  const [headersString, setHeadersString] = useState('');
  const transport = transportOf(formData);
  const remote = transport !== 'stdio';
  /** What the form opened with, to tell an edit from an untouched form. */
  const [baseline, setBaseline] = useState<unknown>(null);
  /**
   * The placeholders the server sent for saved env and header values, by
   * key. The boxes show "(saved value, unchanged)" instead, and a line still
   * reading so goes back as its placeholder, which keeps the saved value.
   */
  const [saved, setSaved] = useState<{ env: Record<string, string>; headers: Record<string, string> }>({ env: {}, headers: {} });

  useEffect(() => {
    if (server) {
      const opened = { ...server, type: transportOf(server) };
      const env = showSavedValues(server.env);
      const headers = showSavedValues(server.headers);
      const text = {
        headers: formatHeaders(headers.shown),
        args: formatArgs(server.args ?? []),
        env: Object.entries(env.shown)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      };
      setSaved({ env: env.saved, headers: headers.saved });
      setFormData(opened);
      setHeadersString(text.headers);
      setArgsString(text.args);
      setEnvString(text.env);
      setBaseline(editedState(opened, text));
    } else {
      const opened: Partial<McpServerConfig> = {
        name: '',
        type: 'stdio',
        command: '',
        args: [],
        env: {},
        capabilities: {},
        metadata: {},
      };
      setSaved({ env: {}, headers: {} });
      setFormData(opened);
      setArgsString('');
      setEnvString('');
      setHeadersString('');
      setBaseline(editedState(opened, { args: '', env: '', headers: '' }));
    }
    setErrors({});
    setTestResult(null);
  }, [server]);

  useReportDirty(
    baseline !== null && !sameValue(baseline, editedState(formData, { args: argsString, env: envString, headers: headersString })),
    onDirtyChange,
  );

  const handleInputChange = (field: keyof McpServerConfig, value: unknown) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) {
      setErrors((prev) => ({ ...prev, [field]: '' }));
    }
  };

  const handleArgsChange = (value: string) => {
    setArgsString(value);
    setFormData((prev) => ({ ...prev, args: parseArgs(value) }));
    if (errors.args) setErrors((prev) => ({ ...prev, args: '' }));
  };

  const handleHeadersChange = (value: string) => {
    setHeadersString(value);
    setFormData((prev) => ({ ...prev, headers: parseHeaders(value).headers }));
    if (errors.headers) setErrors((prev) => ({ ...prev, headers: '' }));
  };

  const handleEnvChange = (value: string) => {
    setEnvString(value);
    setFormData((prev) => ({ ...prev, env: parseEnvLines(value).env }));
    if (errors.env) setErrors((prev) => ({ ...prev, env: '' }));
  };

  const validateForm = (): boolean => {
    const newErrors: FormErrors = {};

    if (!formData.name?.trim()) {
      newErrors.name = 'Server name is required';
    } else if (!/^[a-zA-Z0-9_-]+$/.test(formData.name)) {
      newErrors.name =
        'Server name must contain only alphanumeric characters, hyphens, and underscores';
    }

    if (!remote && !formData.command?.trim()) {
      newErrors.command = 'Command is required';
    }

    if (!remote) {
      const { env, invalid } = parseEnvLines(envString);
      const { problems } = withSavedValues(env, saved.env);
      if (invalid.length) newErrors.env = `Not a KEY=value line: ${invalid[0]}`;
      else if (problems.length) newErrors.env = problems[0];
    }

    if (remote) {
      const url = formData.url?.trim() ?? '';
      if (!url) {
        newErrors.url = 'URL is required';
      } else if (!url.includes('${')) {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            newErrors.url = 'URL must start with http:// or https://';
          }
        } catch {
          newErrors.url = 'Enter a full URL, e.g. https://mcp.example.com/mcp';
        }
      }
      const { headers, invalid } = parseHeaders(headersString);
      const { problems } = withSavedValues(headers, saved.headers);
      if (invalid.length) newErrors.headers = `Not a "Name: value" line: ${invalid[0]}`;
      else if (problems.length) newErrors.headers = problems[0];
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  // Only the fields the transport uses are sent; on a switch between stdio
  // and a remote transport the server also removes the old transport's
  // fields, so a server moved to http does not keep its command.
  const buildConfig = (): McpServerConfig => ({
    name: formData.name || '',
    type: transport,
    ...(remote
      ? { url: formData.url?.trim() || '', headers: withSavedValues(parseHeaders(headersString).headers, saved.headers).values }
      : { command: formData.command || '', args: formData.args || [], env: withSavedValues(parseEnvLines(envString).env, saved.env).values }),
    ...(formData.abilities ? { abilities: formData.abilities } : {}),
    capabilities: formData.capabilities || {},
    metadata: formData.metadata || {},
  });

  const handleTestServer = async () => {
    if (!validateForm() || !onTest || isTesting) return;
    setIsTesting(true);
    setTestResult(null);
    try {
      const result = await onTest(buildConfig());
      setTestResult(result);
    } catch (error) {
      setTestResult({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error occurred',
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;

    try {
      await onSave(buildConfig());
    } catch (error) {
      setErrors({
        general: error instanceof Error ? error.message : 'Failed to save MCP server',
      });
    }
  };

  return (
    <div className={styles.formContainer}>
      <h2 className={styles.title}>{server ? 'Edit MCP Server' : 'New MCP Server'}</h2>

      <form onSubmit={handleSubmit} className={styles.form}>
        <div className={styles.formGroup}>
          <label htmlFor="name" className={styles.label}>
            Server Name *
          </label>
          <input
            type="text"
            id="name"
            value={formData.name || ''}
            onChange={(e) => handleInputChange('name', e.target.value)}
            className={`${styles.input} ${errors.name ? styles.inputError : ''}`}
            placeholder="Enter server name (e.g., my-custom-tool)"
            disabled={isLoading}
          />
          <div className={styles.helpText}>
            Use only letters, numbers, hyphens, and underscores. This will be used as the server
            identifier.
          </div>
          {errors.name && <span className={styles.error}>{errors.name}</span>}
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="type" className={styles.label}>
            Server Type
          </label>
          <Select
            id="type"
            value={transport}
            onChange={(v) => handleInputChange('type', v)}
            options={TRANSPORT_OPTIONS.map(({ value, label }) => ({ value, label }))}
            disabled={isLoading}
          />
          <div className={styles.helpText}>{TRANSPORT_OPTIONS.find((o) => o.value === transport)?.help}</div>
          {errors.type && <span className={styles.error}>{errors.type}</span>}
        </div>

        {remote && (
          <div className={styles.formSection}>
            <h3 className={styles.sectionTitle}>Connection</h3>

            <div className={styles.formGroup}>
              <label htmlFor="url" className={styles.label}>
                URL *
              </label>
              <input
                type="text"
                id="url"
                value={formData.url || ''}
                onChange={(e) => handleInputChange('url', e.target.value)}
                className={`${styles.input} ${errors.url ? styles.inputError : ''}`}
                placeholder={transport === 'sse' ? 'https://mcp.example.com/sse' : 'https://mcp.example.com/mcp'}
                disabled={isLoading}
                spellCheck={false}
              />
              <div className={styles.helpText}>
                The server's MCP endpoint. It is reached from the machine the Syndatis server runs on.
              </div>
              {errors.url && <span className={styles.error}>{errors.url}</span>}
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="headers" className={styles.label}>
                Headers
              </label>
              <SecretLines
                id="headers"
                separator=":"
                value={headersString}
                onChange={handleHeadersChange}
                className={`${styles.textarea} ${errors.headers ? styles.inputError : ''}`}
                placeholder={'Authorization: Bearer ${MY_MCP_TOKEN}'}
                rows={3}
                disabled={isLoading}
                spellCheck={false}
              />
              <div className={styles.helpText}>
                One <code>Name: value</code> per line, sent with every request. <code>{'${VAR}'}</code> is
                replaced from the Syndatis server's environment, so a token need not be stored here.
                A saved value shows as <code>{SAVED_VALUE_TEXT}</code> and is kept; replace that text to change it.
              </div>
              {errors.headers && <span className={styles.error}>{errors.headers}</span>}
            </div>
          </div>
        )}

        {!remote && (
        <div className={styles.formSection}>
          <h3 className={styles.sectionTitle}>Command Configuration</h3>

          <div className={styles.formGroup}>
            <label htmlFor="command" className={styles.label}>
              Command *
            </label>
            <input
              type="text"
              id="command"
              value={formData.command || ''}
              onChange={(e) => handleInputChange('command', e.target.value)}
              className={`${styles.input} ${errors.command ? styles.inputError : ''}`}
              placeholder="Enter command (e.g., node, python, npx)"
              disabled={isLoading}
            />
            <div className={styles.helpText}>The executable command to run the MCP server.</div>
            {errors.command && <span className={styles.error}>{errors.command}</span>}
          </div>

          <div className={styles.formGroup}>
            <label htmlFor="args" className={styles.label}>
              Arguments
            </label>
            <textarea
              id="args"
              value={argsString}
              onChange={(e) => handleArgsChange(e.target.value)}
              className={`${styles.textarea} ${errors.args ? styles.inputError : ''}`}
              placeholder='Enter command arguments separated by spaces (e.g., --port 4040 --root "/data/My Models")'
              rows={2}
              disabled={isLoading}
            />
            <div className={styles.helpText}>
              Command line arguments to pass to the executable, separated by spaces. Quote an
              argument that contains a space.
            </div>
            {errors.args && <span className={styles.error}>{errors.args}</span>}
          </div>

          <div className={styles.formGroup}>
            <label htmlFor="env" className={styles.label}>
              Environment Variables
            </label>
            <SecretLines
              id="env"
              separator="="
              value={envString}
              onChange={handleEnvChange}
              className={`${styles.textarea} ${errors.env ? styles.inputError : ''}`}
              placeholder="KEY=value&#10;ANOTHER_KEY=another_value"
              rows={4}
              disabled={isLoading}
            />
            <div className={styles.helpText}>
              Environment variables in KEY=VALUE format. One per line. Values are hidden until
              you click into the box. A saved value shows as <code>{SAVED_VALUE_TEXT}</code> and is
              kept; replace that text to change it.
            </div>
            {errors.env && <span className={styles.error}>{errors.env}</span>}
          </div>
        </div>
        )}

        <div className={styles.formSection}>
          <h3 className={styles.sectionTitle}>Capabilities (Optional)</h3>

          <div className={styles.formGroup}>
            <label htmlFor="description" className={styles.label}>
              Description
            </label>
            <textarea
              id="description"
              value={(formData.metadata as { description?: string } | undefined)?.description || ''}
              onChange={(e) =>
                handleInputChange('metadata', {
                  ...formData.metadata,
                  description: e.target.value,
                })
              }
              className={styles.textarea}
              placeholder="Brief description of what this server does"
              rows={2}
              disabled={isLoading}
            />
            <div className={styles.helpText}>
              A human-readable description of the server's functionality.
            </div>
          </div>
        </div>

        {errors.general && <div className={styles.errorBanner}>{errors.general}</div>}

        {testResult && (
          <div
            className={`${styles.testResult} ${testResult.success ? styles.testSuccess : styles.testError}`}
          >
            {testResult.success
              ? `✓ ${testResult.detail ?? 'Server test successful'}`
              : `✗ Server test failed: ${testResult.error}`}
          </div>
        )}

        <div className={styles.buttonGroup}>
          {onTest && (
            <button
              type="button"
              onClick={handleTestServer}
              disabled={isLoading || isTesting}
              className={`${styles.button} ${styles.testButton}`}
            >
              {isTesting ? 'Testing...' : 'Test Server'}
            </button>
          )}

          <div className={styles.primaryActions}>
            <button
              type="button"
              onClick={onCancel}
              disabled={isLoading}
              className={`${styles.button} ${styles.cancelButton}`}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isLoading}
              className={`${styles.button} ${styles.saveButton}`}
            >
              {isLoading ? 'Saving...' : 'Save Server'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};

export default MCPServerForm;
