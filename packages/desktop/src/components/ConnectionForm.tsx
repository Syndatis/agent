import { reasoningEfforts } from '@syndatis-agent/core/lib/reasoning-effort';
import { ConnectionConfig, type ConnectionModalities } from '@syndatis-agent/core/types/connection';
import React, { useState, useEffect } from 'react';


import { fetchModels, type ModelId } from '../lib/api';

import styles from './ConnectionForm.module.css';
import Select from './Select';

/** Providers that speak OpenAI's APIs, and so can use either Chat Completions or Responses. */
const OPENAI_FAMILY = ['openai', 'openai-compatible', 'openrouter', 'chutes', 'lmstudio', 'ollama'];

/** An effort level as the session picker names it. */
function effortLabel(effort: string): string {
  return effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** Render a probed modality: yes / no / not probed. */
function modalityLabel(value: boolean | undefined): string {
  return value === true ? 'yes' : value === false ? 'no' : 'not probed';
}

export interface ConnectionFormProps {
  connection?: ConnectionConfig | null;
  onSave: (config: ConnectionConfig) => Promise<void>;
  onCancel: () => void;
  onTest?: (config: ConnectionConfig) => Promise<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities }>;
  isLoading?: boolean;
}

interface FormErrors {
  [key: string]: string;
}

/**
 * Connection form (ported from electron-app).
 *
 * Behavior change vs Electron:
 * The original reads OS env vars via `window.electronAPI.getEnv()` to
 * pre-fill API key inputs (e.g. from `OPENAI_API_KEY`). The server does
 * not expose raw environment on purpose. On the desktop build, the
 * saved connection's apiKey is the source of truth; new connections
 * start blank and the user pastes their key.
 */
const ConnectionForm: React.FC<ConnectionFormProps> = ({
  connection,
  onSave,
  onCancel,
  onTest,
  isLoading = false,
}) => {
  const [formData, setFormData] = useState<Partial<ConnectionConfig>>({
    id: '',
    name: '',
    provider: undefined,
    baseUrl: '',
    apiKey: '',
    model: '',
    timeout: 30000,
    contextWindow: undefined,
    maxCompletionTokens: undefined,
    maxParallel: undefined,
    retryPolicy: {
      maxRetries: 3,
      initialDelay: 1000,
      maxDelay: 10000,
      backoffMultiplier: 2,
      useJitter: true,
    },
    metadata: {},
  });

  const [errors, setErrors] = useState<FormErrors>({});
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities } | null>(null);
  const [availableModels, setAvailableModels] = useState<ModelId[]>([]);
  const [isLoadingModels, setIsLoadingModels] = useState(false);

  const providers = [
    { value: 'openai', label: 'OpenAI', requiresApiKey: true, requiresBaseUrl: false },
    { value: 'openai-compatible', label: 'OpenAI Compatible', requiresApiKey: true, requiresBaseUrl: true },
    { value: 'mistral', label: 'Mistral', requiresApiKey: true, requiresBaseUrl: false },
    { value: 'gemini', label: 'Gemini', requiresApiKey: true, requiresBaseUrl: false },
    { value: 'anthropic', label: 'Anthropic', requiresApiKey: true, requiresBaseUrl: false, allowsBaseUrl: true },
    { value: 'openrouter', label: 'OpenRouter', requiresApiKey: true, requiresBaseUrl: false },
    { value: 'chutes', label: 'Chutes', requiresApiKey: true, requiresBaseUrl: false },
    { value: 'lmstudio', label: 'LMStudio', requiresApiKey: false, requiresBaseUrl: true },
    { value: 'ollama', label: 'Ollama', requiresApiKey: false, requiresBaseUrl: true },
  ];

  useEffect(() => {
    if (connection) {
      setFormData(connection);
    } else {
      setFormData({
        id: '',
        name: '',
        provider: undefined,
        baseUrl: '',
        apiKey: '',
        model: '',
        timeout: 30000,
        retryPolicy: {
          maxRetries: 3,
          initialDelay: 1000,
          maxDelay: 10000,
          backoffMultiplier: 2,
          useJitter: true,
        },
        metadata: {},
      });
    }
    setErrors({});
    setTestResult(null);
  }, [connection]);

  // Load models when provider or API key changes.
  useEffect(() => {
    const loadModelsForProvider = async () => {
      if (!formData.provider) return;

      const needsApiKey = ['gemini', 'openai', 'openai-compatible', 'mistral', 'anthropic', 'openrouter', 'chutes'].includes(
        formData.provider,
      );
      const needsModels = [
        'lmstudio',
        'ollama',
        'gemini',
        'openai',
        'openai-compatible',
        'mistral',
        'anthropic',
        'openrouter',
        'chutes',
      ].includes(formData.provider);

      if (!needsModels) {
        setAvailableModels([]);
        return;
      }

      if (needsApiKey && !formData.apiKey) {
        setAvailableModels([]);
        return;
      }

      setIsLoadingModels(true);
      try {
        let models: ModelId[] = [];
        switch (formData.provider) {
          case 'lmstudio':
            models = await fetchModels('lmstudio');
            break;
          case 'ollama':
            models = await fetchModels('ollama');
            break;
          case 'gemini':
            models = await fetchModels('gemini', { providerApiKey: formData.apiKey });
            break;
          case 'openai':
            models = await fetchModels('openai', { providerApiKey: formData.apiKey });
            break;
          case 'openai-compatible':
            models = await fetchModels('openai-compatible', {
              providerApiKey: formData.apiKey,
              baseUrl: formData.baseUrl || undefined,
            });
            break;
          case 'mistral':
            models = await fetchModels('mistral', { providerApiKey: formData.apiKey });
            break;
          case 'anthropic':
            // Fetch the ACTUAL model list from the endpoint (respecting a
            // custom base URL); on failure the catch below clears the list
            // and the model field falls back to free text.
            models = await fetchModels('anthropic', {
              providerApiKey: formData.apiKey,
              baseUrl: formData.baseUrl || undefined,
            });
            break;
          case 'openrouter':
            models = await fetchModels('openai-compatible', {
              providerApiKey: formData.apiKey,
              baseUrl: 'https://openrouter.ai/api/v1',
            });
            break;
          case 'chutes':
            models = await fetchModels('openai-compatible', {
              providerApiKey: formData.apiKey,
              baseUrl: 'https://llm.chutes.ai/v1',
            });
            break;
          default:
            break;
        }
        setAvailableModels(models);
      } catch (error) {
        console.error(`Error loading models for ${formData.provider}:`, error);
        setAvailableModels([]);
      } finally {
        setIsLoadingModels(false);
      }
    };

    loadModelsForProvider();
    // formData.baseUrl is a dependency because the Anthropic branch fetches
    // models from the (possibly custom) endpoint — a base-URL change should
    // re-resolve the model list.
  }, [formData.provider, formData.apiKey, formData.baseUrl]);

  useEffect(() => {
    if (testResult) setTestResult(null);
    // testResult is intentionally omitted: this effect clears a stale result
    // when form fields change; depending on it would wipe a just-set result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.name, formData.provider, formData.baseUrl, formData.apiKey, formData.model, formData.wireApi, formData.reasoningEffort]);

  // Seed default base URLs per provider.
  useEffect(() => {
    if (!formData.provider) return;
    if (formData.baseUrl) return;
    const defaults: Record<string, string> = {
      lmstudio: 'http://localhost:1234',
      ollama: 'http://localhost:11434',
      'openai-compatible': 'https://api.openai.com',
      mistral: 'https://api.mistral.ai',
      gemini: 'https://generativelanguage.googleapis.com',
      openrouter: 'https://openrouter.ai/api/v1',
      chutes: 'https://llm.chutes.ai/v1',
    };
    const next = defaults[formData.provider];
    if (next) setFormData((prev) => ({ ...prev, baseUrl: next }));
    // Re-seed only when the provider changes; formData.baseUrl is read as a
    // guard, not a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.provider]);

  const generateConnectionId = (name: string): string => {
    const safeName = name?.trim() || 'connection';
    const baseId = safeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const hash = Math.random().toString(36).substring(2, 8);
    return `${baseId}-${hash}`;
  };

  // The provider's effort levels, none for a model its listing says does not reason.
  const providerEfforts = reasoningEfforts(formData.provider ?? '');
  const modelReasons = availableModels.find((m) => m.id === formData.model)?.reasoning;
  const efforts = modelReasons === false ? [] : providerEfforts;
  const effort = formData.reasoningEffort && efforts.includes(formData.reasoningEffort) ? formData.reasoningEffort : undefined;

  const handleInputChange = (field: keyof ConnectionConfig, value: unknown) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: '' }));
  };

  const handleRetryPolicyChange = (
    field: keyof NonNullable<ConnectionConfig['retryPolicy']>,
    value: unknown,
  ) => {
    setFormData((prev) => ({
      ...prev,
      retryPolicy: { ...prev.retryPolicy!, [field]: value },
    }));
  };

  const validateForm = (): boolean => {
    const newErrors: FormErrors = {};
    if (!formData.name?.trim()) newErrors.name = 'Connection name is required';
    if (!formData.provider) newErrors.provider = 'Provider is required';

    const selectedProvider = providers.find((p) => p.value === formData.provider);
    if (selectedProvider) {
      if (selectedProvider.requiresApiKey && !formData.apiKey?.trim()) {
        newErrors.apiKey = `${selectedProvider.label} requires an API key`;
      }
      if (selectedProvider.requiresBaseUrl && !formData.baseUrl?.trim()) {
        newErrors.baseUrl = `${selectedProvider.label} requires a base URL`;
      }
      // Validate URL format whenever a base URL is provided — required
      // (openai-compatible/ollama/…) OR an optional custom endpoint
      // (anthropic). An empty optional field is fine (SDK default).
      if (formData.baseUrl?.trim()) {
        try {
          new URL(formData.baseUrl);
        } catch {
          newErrors.baseUrl = 'Please enter a valid URL';
        }
      }
      if (
        (formData.provider === 'lmstudio' ||
          formData.provider === 'ollama' ||
          formData.provider === 'openai-compatible') &&
        !formData.model?.trim()
      ) {
        newErrors.model = `${selectedProvider.label} requires a model name`;
      }
    }

    if (formData.timeout && formData.timeout <= 0) {
      newErrors.timeout = 'Timeout must be a positive number';
    }

    if (formData.retryPolicy) {
      const retry = formData.retryPolicy;
      if (retry.maxRetries < 0) newErrors.retryPolicy = 'Max retries must be non-negative';
      if (retry.initialDelay < 0) newErrors.retryPolicy = 'Initial delay must be non-negative';
      if (retry.maxDelay < retry.initialDelay) {
        newErrors.retryPolicy = 'Max delay must be greater than or equal to initial delay';
      }
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const buildConfig = (): ConnectionConfig => ({
    id: connection ? formData.id || '' : generateConnectionId(formData.name || ''),
    name: formData.name || '',
    provider: formData.provider as ConnectionConfig['provider'],
    baseUrl: formData.baseUrl,
    apiKey: formData.apiKey,
    model: formData.model,
    timeout: formData.timeout,
    ...(typeof formData.contextWindow === 'number' && formData.contextWindow > 0
      ? { contextWindow: formData.contextWindow }
      : {}),
    ...(typeof formData.maxCompletionTokens === 'number' && formData.maxCompletionTokens > 0
      ? { maxCompletionTokens: formData.maxCompletionTokens }
      : {}),
    ...(typeof formData.maxParallel === 'number' && formData.maxParallel > 1
      ? { maxParallel: formData.maxParallel }
      : {}),
    ...(formData.wireApi && OPENAI_FAMILY.includes(formData.provider ?? '') ? { wireApi: formData.wireApi } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    retryPolicy: formData.retryPolicy,
    metadata: formData.metadata,
  });

  const handleTestConnection = async () => {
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
      const config = buildConfig();
      if (connection && formData.id) {
        // existing id is kept when editing.
        config.id = formData.id;
      }
      await onSave(config);
    } catch (error) {
      setErrors({
        general: error instanceof Error ? error.message : 'Failed to save connection',
      });
    }
  };

  const selectedProvider = providers.find((p) => p.value === formData.provider);
  const modelProviders = ['gemini', 'openai', 'mistral', 'anthropic', 'openrouter', 'chutes'];

  return (
    <div className={styles.formContainer}>
      <h2 className={styles.title}>{connection ? 'Edit Connection' : 'New Connection'}</h2>

      <form onSubmit={handleSubmit} className={styles.form}>
        <div className={styles.formGroup}>
          <label htmlFor="name" className={styles.label}>
            Connection Name *
          </label>
          <input
            type="text"
            id="name"
            value={formData.name || ''}
            onChange={(e) => handleInputChange('name', e.target.value)}
            className={`${styles.input} ${errors.name ? styles.inputError : ''}`}
            placeholder="Enter connection name"
            disabled={isLoading}
          />
          {errors.name && <span className={styles.error}>{errors.name}</span>}
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="provider" className={styles.label}>
            Provider *
          </label>
          <Select
            id="provider"
            value={formData.provider || ''}
            onChange={(v) => {
              handleInputChange('provider', v);
              // OpenAI's own endpoint serves its newest models on the Responses API.
              if (!connection && v === 'openai' && !formData.wireApi) handleInputChange('wireApi', 'responses');
            }}
            options={providers.map((p) => ({ value: p.value, label: p.label }))}
            placeholder="Select a provider"
            disabled={isLoading}
          />
          {errors.provider && <span className={styles.error}>{errors.provider}</span>}
        </div>

        {selectedProvider?.requiresApiKey && (
          <div className={styles.formGroup}>
            <label htmlFor="apiKey" className={styles.label}>
              API Key *
            </label>
            <input
              type="password"
              id="apiKey"
              value={formData.apiKey || ''}
              onChange={(e) => handleInputChange('apiKey', e.target.value)}
              className={`${styles.input} ${errors.apiKey ? styles.inputError : ''}`}
              placeholder={`Enter ${selectedProvider.label} API key`}
              disabled={isLoading}
            />
            {errors.apiKey && <span className={styles.error}>{errors.apiKey}</span>}
          </div>
        )}

        {(selectedProvider?.requiresBaseUrl || selectedProvider?.allowsBaseUrl) && (
          <div className={styles.formGroup}>
            <label htmlFor="baseUrl" className={styles.label}>
              Base URL {selectedProvider?.requiresBaseUrl ? '*' : '(optional — custom endpoint)'}
            </label>
            <input
              type="url"
              id="baseUrl"
              value={formData.baseUrl || ''}
              onChange={(e) => handleInputChange('baseUrl', e.target.value)}
              className={`${styles.input} ${errors.baseUrl ? styles.inputError : ''}`}
              placeholder={
                selectedProvider?.requiresBaseUrl
                  ? `Enter ${selectedProvider.label} base URL`
                  : `Leave blank for the default ${selectedProvider?.label} endpoint`
              }
              disabled={isLoading}
            />
            {errors.baseUrl && <span className={styles.error}>{errors.baseUrl}</span>}
          </div>
        )}

        <div className={styles.formGroup}>
          <label htmlFor="model" className={styles.label}>
            Model{' '}
            {selectedProvider?.requiresBaseUrl || formData.provider === 'openai-compatible' ? '*' : ''}
          </label>
          {availableModels.length > 0 ? (
            <Select
              id="model"
              value={formData.model || ''}
              onChange={(v) => handleInputChange('model', v)}
              options={availableModels.map((m) => ({ value: m.id, label: m.id }))}
              placeholder="Select a model"
              disabled={isLoading}
            />
          ) : (
            <input
              type="text"
              id="model"
              value={formData.model || ''}
              onChange={(e) => handleInputChange('model', e.target.value)}
              className={`${styles.input} ${errors.model ? styles.inputError : ''}`}
              placeholder={
                isLoadingModels
                  ? 'Loading models...'
                  : formData.provider && modelProviders.includes(formData.provider)
                    ? 'Enter API key first to load available models'
                    : 'Enter model name (e.g., gpt-5, llama2)'
              }
              disabled={
                isLoading ||
                (!!formData.provider &&
                  modelProviders.includes(formData.provider) &&
                  isLoadingModels)
              }
            />
          )}
          {formData.provider && modelProviders.includes(formData.provider) && !formData.apiKey && (
            <div className={styles.helpText}>
              Enter your API key to automatically load available models
            </div>
          )}
          {errors.model && <span className={styles.error}>{errors.model}</span>}
        </div>

        {OPENAI_FAMILY.includes(formData.provider ?? '') && (
          <div className={styles.formGroup}>
            <label htmlFor="wireApi" className={styles.label}>
              API
            </label>
            <Select
              id="wireApi"
              value={formData.wireApi ?? 'chat'}
              onChange={(v) => handleInputChange('wireApi', v)}
              options={[
                { value: 'chat', label: 'Chat Completions' },
                { value: 'responses', label: 'Responses' },
              ]}
              disabled={isLoading}
            />
            <div className={styles.helpText}>
              Responses keeps a reasoning model&apos;s reasoning across tool calls and shows its
              summaries; some OpenAI models are served there only. Other servers may offer only
              Chat Completions.
            </div>
          </div>
        )}

        {providerEfforts.length > 0 && (
          <div className={styles.formGroup}>
            <label htmlFor="reasoningEffort" className={styles.label}>
              Effort
            </label>
            <Select
              id="reasoningEffort"
              value={effort ?? ''}
              onChange={(v) => handleInputChange('reasoningEffort', v || undefined)}
              options={[{ value: '', label: 'Model default' }, ...efforts.map((e) => ({ value: e, label: effortLabel(e) }))]}
              disabled={isLoading || efforts.length === 0}
            />
            <div className={styles.helpText}>
              {efforts.length === 0
                ? 'This model does not reason, so it takes no effort level.'
                : 'How hard a reasoning model thinks, sent with every request on this connection unless a session picks its own. Each model takes some of these levels; a test shows whether it takes this one.'}
            </div>
          </div>
        )}

        <div className={styles.formGroup}>
          <label htmlFor="timeout" className={styles.label}>
            Timeout (ms)
          </label>
          <input
            type="number"
            id="timeout"
            value={formData.timeout || 30000}
            onChange={(e) => handleInputChange('timeout', parseInt(e.target.value) || 30000)}
            className={`${styles.input} ${errors.timeout ? styles.inputError : ''}`}
            min="1000"
            step="1000"
            disabled={isLoading}
          />
          {errors.timeout && <span className={styles.error}>{errors.timeout}</span>}
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="contextWindow" className={styles.label}>
            Context window (tokens, optional)
          </label>
          <input
            type="number"
            id="contextWindow"
            value={formData.contextWindow ?? ''}
            placeholder="auto (model lookup)"
            onChange={(e) => {
              const raw = e.target.value.trim();
              const parsed = raw === '' ? undefined : parseInt(raw, 10);
              handleInputChange(
                'contextWindow',
                parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
              );
            }}
            className={styles.input}
            min="1024"
            step="1024"
            disabled={isLoading}
          />
          <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
            Override the model-name lookup. Required for local providers (llama.cpp,
            lmstudio, ollama) so proactive context compaction can trigger before the
            server rejects an oversized payload.
          </div>
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="maxCompletionTokens" className={styles.label}>
            Max output tokens (optional)
          </label>
          <input
            type="number"
            id="maxCompletionTokens"
            value={formData.maxCompletionTokens ?? ''}
            placeholder="provider default (Anthropic/Mistral 64000)"
            onChange={(e) => {
              const raw = e.target.value.trim();
              const parsed = raw === '' ? undefined : parseInt(raw, 10);
              handleInputChange(
                'maxCompletionTokens',
                parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
              );
            }}
            className={styles.input}
            min="256"
            step="256"
            disabled={isLoading}
          />
          <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
            Caps the model's <em>output</em> per response (max_completion_tokens). Leave
            blank for the provider default. Raise it for long file writes; too low a value
            truncates large tool-call arguments mid-stream.
          </div>
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="maxParallel" className={styles.label}>
            Max parallelism (optional)
          </label>
          <input
            type="number"
            id="maxParallel"
            value={formData.maxParallel ?? ''}
            placeholder="1 (sequential)"
            onChange={(e) => {
              const raw = e.target.value.trim();
              const parsed = raw === '' ? undefined : parseInt(raw, 10);
              handleInputChange(
                'maxParallel',
                parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
              );
            }}
            className={styles.input}
            min="1"
            step="1"
            disabled={isLoading}
          />
          <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
            How many elements a parallel-enabled Foreach loop may process at once on this
            connection. Size it to what the server can genuinely serve concurrently (e.g.
            llama.cpp <code>--parallel</code> slots). Leave blank for sequential.
          </div>
        </div>

        <div className={styles.formSection}>
          <h3 className={styles.sectionTitle}>Retry Policy</h3>

          <div className={styles.formRow}>
            <div className={styles.formGroup}>
              <label htmlFor="maxRetries" className={styles.label}>
                Max Retries
              </label>
              <input
                type="number"
                id="maxRetries"
                value={formData.retryPolicy?.maxRetries || 3}
                onChange={(e) => handleRetryPolicyChange('maxRetries', parseInt(e.target.value) || 3)}
                className={styles.input}
                min="0"
                disabled={isLoading}
              />
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="initialDelay" className={styles.label}>
                Initial Delay (ms)
              </label>
              <input
                type="number"
                id="initialDelay"
                value={formData.retryPolicy?.initialDelay || 1000}
                onChange={(e) =>
                  handleRetryPolicyChange('initialDelay', parseInt(e.target.value) || 1000)
                }
                className={styles.input}
                min="0"
                step="100"
                disabled={isLoading}
              />
            </div>
          </div>

          <div className={styles.formRow}>
            <div className={styles.formGroup}>
              <label htmlFor="maxDelay" className={styles.label}>
                Max Delay (ms)
              </label>
              <input
                type="number"
                id="maxDelay"
                value={formData.retryPolicy?.maxDelay || 10000}
                onChange={(e) =>
                  handleRetryPolicyChange('maxDelay', parseInt(e.target.value) || 10000)
                }
                className={styles.input}
                min="0"
                step="1000"
                disabled={isLoading}
              />
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="backoffMultiplier" className={styles.label}>
                Backoff Multiplier
              </label>
              <input
                type="number"
                id="backoffMultiplier"
                value={formData.retryPolicy?.backoffMultiplier || 2}
                onChange={(e) =>
                  handleRetryPolicyChange('backoffMultiplier', parseFloat(e.target.value) || 2)
                }
                className={styles.input}
                min="1"
                step="0.1"
                disabled={isLoading}
              />
            </div>
          </div>

          {errors.retryPolicy && <span className={styles.error}>{errors.retryPolicy}</span>}
        </div>

        {errors.general && <div className={styles.errorBanner}>{errors.general}</div>}

        {testResult && (
          <div
            className={`${styles.testResult} ${testResult.success ? styles.testSuccess : styles.testError}`}
          >
            {testResult.success
              ? `✓ Connection test successful — the model replied${
                  testResult.response ? `: “${testResult.response}”` : ''
                }`
              : `✗ Connection test failed: ${testResult.error}`}
            {testResult.success && testResult.modalities && (
              <div className={styles.modalityLine}>
                {`Input modalities — image: ${modalityLabel(testResult.modalities.image)}, audio: ${modalityLabel(testResult.modalities.audio)}`}
                {testResult.modalities.probedAt
                  ? ` (probed ${new Date(testResult.modalities.probedAt).toLocaleString()})`
                  : ''}
              </div>
            )}
          </div>
        )}
        {!testResult && connection?.modalities && (
          <div className={styles.modalityLine}>
            {`Stored input modalities — image: ${modalityLabel(connection.modalities.image)}, audio: ${modalityLabel(connection.modalities.audio)}`}
            {connection.modalities.probedAt
              ? ` (probed ${new Date(connection.modalities.probedAt).toLocaleString()})`
              : ''}
          </div>
        )}

        <div className={styles.buttonGroup}>
          {onTest && (
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={isLoading || isTesting}
              className={`${styles.button} ${styles.testButton}`}
            >
              {isTesting ? 'Testing...' : 'Test Connection'}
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
              {isLoading ? 'Saving...' : 'Save Connection'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};

export default ConnectionForm;
