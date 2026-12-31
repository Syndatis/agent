import { reasoningEfforts } from '@syndatis-agent/core/lib/reasoning-effort';
import { ConnectionConfig, isAgentProvider, isConnectionActive, isTextConnection, withCurrentProvider, type ConnectionModalities } from '@syndatis-agent/core/types/connection';
import React, { useState, useEffect, useRef } from 'react';

import { useReportDirty } from '../hooks/useDiscardGuard';
import { useExecutorModels } from '../hooks/useExecutorModels';
import { agentDefaultLabel, effortLabel, isAbsolutePath } from '../lib/agent-labels';
import { fetchModels, type ModelId } from '../lib/api';
import { sameValue } from '../lib/same-value';

import { AGENT_FORMS, PROVIDERS, baseUrlAfterProviderChange, presetAt, providerInfo, requiresApiKey } from './connection-providers';
import styles from './ConnectionForm.module.css';
import DirectoryPicker from './DirectoryPicker';
import Select from './Select';

/** The model select's entry for typing a model id the catalogue does not list. */
const CUSTOM_MODEL = '__custom';

/** How long typing in the key or address waits before the model list is asked again. */
const MODEL_LIST_DEBOUNCE_MS = 400;

/** A whole number typed into a box, 0 included; `fallback` for anything that is not one. */
function wholeOr(raw: string, fallback: number): number {
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

/** The object without its undefined keys (a null, which removes a stored field, stays). */
function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** A base URL as the server compares one: without trailing slashes. */
const sameUrl = (a: string | undefined, b: string | undefined) => (a ?? '').replace(/\/+$/, '') === (b ?? '').replace(/\/+$/, '');

/** The form a new connection opens with. */
function blankConnection(): Partial<ConnectionConfig> {
  return {
    id: '',
    name: '',
    provider: undefined,
    baseUrl: '',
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
  };
}

/** A saved connection as the form edits it: its key stays apart, in `savedKey`, and a retired provider type reads as openai-compatible. */
function editable(connection: ConnectionConfig): Partial<ConnectionConfig> {
  const { apiKey: _savedKey, ...rest } = connection;
  return withCurrentProvider(rest);
}

/** Render a probed modality: yes / no / not probed. */
function modalityLabel(value: boolean | undefined): string {
  return value === true ? 'yes' : value === false ? 'no' : 'not probed';
}

export interface ConnectionFormProps {
  connection?: ConnectionConfig | null;
  /** Every saved connection, to pick a fallback from. */
  connections?: ConnectionConfig[];
  onSave: (config: ConnectionConfig) => Promise<void>;
  onCancel: () => void;
  onTest?: (config: ConnectionConfig) => Promise<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities }>;
  isLoading?: boolean;
  /** Told whether the form holds edits that are not saved, and false once it closes. */
  onDirtyChange?: (dirty: boolean) => void;
}

interface FormErrors {
  [key: string]: string;
}

/**
 * The connection form. A new connection starts without a key (the server
 * does not expose its environment), so the user pastes one. A saved
 * connection's key never reaches the form: the server sends a placeholder
 * for it, the key box starts empty, and a save sends a key only when the
 * user typed a new one. On an edit a cleared optional field is sent as null,
 * which the server reads as "remove it": a key left out keeps its stored value.
 */
const ConnectionForm: React.FC<ConnectionFormProps> = ({
  connection,
  connections = [],
  onSave,
  onCancel,
  onTest,
  isLoading = false,
  onDirtyChange,
}) => {
  const [formData, setFormData] = useState<Partial<ConnectionConfig>>(() => (connection ? editable(connection) : blankConnection()));
  /** What the form opened with, to tell an edit from an untouched form. */
  const [baseline, setBaseline] = useState<Partial<ConnectionConfig>>(formData);
  /** A key the user typed; empty keeps the saved one. */
  const [newKey, setNewKey] = useState('');
  /** The server's placeholder for the key saved with this connection, if it has one. */
  const savedKey = connection?.apiKey || undefined;

  const [errors, setErrors] = useState<FormErrors>({});
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities } | null>(null);
  const [availableModels, setAvailableModels] = useState<ModelId[]>([]);
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  /** The agent's own models and effort levels, for a connection that drives one: they come from the agent, not from a provider endpoint. */
  const agentCatalog = useExecutorModels(isAgentProvider(formData.provider) ? formData.provider : undefined);
  const [customAgentModel, setCustomAgentModel] = useState(false);

  const isAgent = isAgentProvider(formData.provider);
  const agentForm = isAgentProvider(formData.provider) ? AGENT_FORMS[formData.provider] : undefined;
  const defaultLabel = agentDefaultLabel(formData.provider);

  // A saved connection keeps its kind: the server refuses a change between a
  // CLI and a text provider, which would strand every chat pinned to it.
  const selectableProviders = connection
    ? PROVIDERS.filter((p) => isAgentProvider(p.value) === isAgentProvider(connection.provider))
    : PROVIDERS;

  useEffect(() => {
    const opened = connection ? editable(connection) : blankConnection();
    setFormData(opened);
    setBaseline(opened);
    setNewKey('');
    setErrors({});
    setTestResult(null);
  }, [connection]);

  useReportDirty(!!newKey || !sameValue(baseline, formData), onDirtyChange);

  // Load models when the provider, key or address changes. Typing in the key
  // or address waits a moment, and an answer that arrives after a newer
  // request started is dropped. A saved connection with no new key typed is
  // named by its id, so the server uses its key at its own address; asked at
  // another address (a fixed one, or one the user changed) the server's
  // placeholder stands for the key instead.
  const lastModelProvider = useRef(formData.provider);
  const savedId = connection?.id;
  const savedBaseUrl = connection?.baseUrl;
  useEffect(() => {
    const info = providerInfo(formData.provider);
    if (!formData.provider || !info?.models) {
      setAvailableModels([]);
      return;
    }
    const typedKey = newKey.trim();
    const baseUrl = formData.baseUrl || undefined;
    // A server is asked once there is an address to ask, and a key if it needs one.
    if ((requiresApiKey(formData.provider, baseUrl) && !typedKey && !savedKey) || (info.baseUrl === 'required' && !baseUrl?.trim())) {
      setAvailableModels([]);
      return;
    }
    const providerChanged = lastModelProvider.current !== formData.provider;
    lastModelProvider.current = formData.provider;
    let alive = true;
    const { source } = info.models;
    const keyFor = (): Parameters<typeof fetchModels>[1] => {
      if (typedKey) return { providerApiKey: typedKey, baseUrl };
      if (!savedKey) return { baseUrl };
      if (savedId && sameUrl(baseUrl, savedBaseUrl)) return { connectionId: savedId, baseUrl };
      return { providerApiKey: savedKey, baseUrl };
    };
    const timer = setTimeout(() => {
      setIsLoadingModels(true);
      fetchModels(source, keyFor())
        .then((models) => { if (alive) setAvailableModels(models); })
        .catch((error) => {
          if (!alive) return;
          console.error(`Error loading models for ${formData.provider}:`, error);
          setAvailableModels([]);
        })
        .finally(() => { if (alive) setIsLoadingModels(false); });
    }, providerChanged ? 0 : MODEL_LIST_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
      setIsLoadingModels(false);
    };
  }, [formData.provider, newKey, formData.baseUrl, savedKey, savedId, savedBaseUrl]);

  useEffect(() => setCustomAgentModel(false), [formData.provider]);

  useEffect(() => {
    if (testResult) setTestResult(null);
    // testResult is intentionally omitted: this effect clears a stale result
    // when form fields change; depending on it would wipe a just-set result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.name, formData.provider, formData.baseUrl, newKey, formData.model, formData.wireApi, formData.reasoningEffort]);

  // The provider's effort levels, none for a model its listing says does not reason.
  const providerEfforts = reasoningEfforts(formData.provider ?? '');
  const modelReasons = availableModels.find((m) => m.id === formData.model)?.reasoning;
  const efforts = modelReasons === false ? [] : providerEfforts;
  const effort = formData.reasoningEffort && efforts.includes(formData.reasoningEffort) ? formData.reasoningEffort : undefined;

  const fallbackOptions = connections
    .filter((c) => c.id !== connection?.id && (isTextConnection(c) || c.id === formData.fallbackConnectionId))
    .map((c) => ({ value: c.id, label: isConnectionActive(c) ? c.name : `${c.name} (inactive)` }));
  // One deleted since is shown, so the user can replace it.
  if (formData.fallbackConnectionId && !fallbackOptions.some((o) => o.value === formData.fallbackConnectionId)) {
    fallbackOptions.push({ value: formData.fallbackConnectionId, label: `${formData.fallbackConnectionId} (not found)` });
  }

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

    if (isAgent) {
      const directory = formData.metadata?.directory?.trim();
      if (directory && !isAbsolutePath(directory)) newErrors.directory = 'Enter an absolute path, or leave it empty';
      if (customAgentModel && !formData.model?.trim()) newErrors.model = `Enter a model ID, or pick ${defaultLabel}`;
      setErrors(newErrors);
      return Object.keys(newErrors).length === 0;
    }

    const selectedProvider = providerInfo(formData.provider);
    if (selectedProvider) {
      if (requiresApiKey(formData.provider, formData.baseUrl) && !newKey.trim() && !savedKey) {
        newErrors.apiKey = `${presetAt(formData.provider, formData.baseUrl)?.label ?? selectedProvider.label} requires an API key`;
      }
      if (selectedProvider.baseUrl === 'required' && !formData.baseUrl?.trim()) {
        newErrors.baseUrl = `${selectedProvider.label} requires a base URL`;
      }
      // A base URL the form shows must parse, required or an optional custom
      // endpoint (anthropic). An empty optional field means the SDK default.
      if (selectedProvider.baseUrl && formData.baseUrl?.trim()) {
        try {
          new URL(formData.baseUrl);
        } catch {
          newErrors.baseUrl = 'Please enter a valid URL';
        }
      }
      if (selectedProvider.requiresModel && !formData.model?.trim()) {
        newErrors.model = `${selectedProvider.label} requires a model name`;
      }
    }

    if (formData.timeout && formData.timeout <= 0) {
      newErrors.timeout = 'Timeout must be a positive number';
    }
    if (formData.stallTimeout && formData.stallTimeout <= 0) {
      newErrors.stallTimeout = 'Stall timeout must be a positive number';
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

  // On an edit a cleared optional field goes out as null: the server merges
  // an update over the saved connection, so a key left out keeps its old
  // value. (The config type has no null; it is the wire's word for "unset".)
  const unset = (connection ? null : undefined) as undefined;

  /**
   * A CLI connection carries only what the agent takes: no base URL, API key,
   * wire API, timeout, window, token cap or retry policy, whatever the form
   * held for another provider before.
   */
  const buildAgentConfig = (): ConnectionConfig => {
    const { access: _access, directory: _directory, ...rest } = formData.metadata ?? {};
    const directory = formData.metadata?.directory?.trim();
    const model = formData.model?.trim();
    return {
      // A new connection goes without an id: the server makes one from its name.
      id: connection ? formData.id || '' : '',
      name: formData.name || '',
      provider: formData.provider as ConnectionConfig['provider'],
      ...(model ? { model } : connection ? { model: unset } : {}),
      ...(formData.reasoningEffort ? { reasoningEffort: formData.reasoningEffort } : connection ? { reasoningEffort: unset } : {}),
      metadata: {
        ...rest,
        access: formData.metadata?.access === 'read-only' ? 'read-only' : 'workspace-write',
        ...(directory ? { directory } : {}),
      },
    };
  };

  /**
   * `forTest`: a test with no new key typed sends the server's placeholder,
   * which it reads as the saved key. A save sends no key unless one was typed.
   * Cleared fields are omitted from tests; only saves take null as "remove".
   */
  const buildTextConfig = (forTest: boolean): ConnectionConfig => {
    const info = providerInfo(formData.provider);
    const cleared = forTest ? undefined : unset;
    const positive = (n: number | undefined, min = 0) => (typeof n === 'number' && n > min ? n : cleared);
    // A Base URL the form does not show is left out (an edit keeps the stored
    // one), except after a provider change, when the old provider's is removed.
    const providerChanged = !!connection && connection.provider !== formData.provider;
    const baseUrl = info?.baseUrl ? formData.baseUrl : providerChanged ? cleared : undefined;
    return withoutUndefined({
      id: connection ? formData.id || '' : '',
      name: formData.name || '',
      provider: formData.provider as ConnectionConfig['provider'],
      baseUrl,
      apiKey: newKey.trim() || (forTest ? savedKey : undefined),
      model: formData.model,
      timeout: formData.timeout,
      stallTimeout: positive(formData.stallTimeout),
      contextWindow: positive(formData.contextWindow),
      maxCompletionTokens: positive(formData.maxCompletionTokens),
      // 1 is sequential, the default.
      maxParallel: positive(formData.maxParallel, 1),
      wireApi: formData.wireApi && info?.openaiFamily ? formData.wireApi : cleared,
      reasoningEffort: effort ?? cleared,
      fallbackConnectionId: formData.fallbackConnectionId || cleared,
      retryPolicy: formData.retryPolicy,
      metadata: formData.metadata,
    });
  };

  const buildConfig = (forTest = false): ConnectionConfig => (isAgent ? buildAgentConfig() : buildTextConfig(forTest));

  const handleTestConnection = async () => {
    if (!validateForm() || !onTest || isTesting) return;

    setIsTesting(true);
    setTestResult(null);
    try {
      const result = await onTest(buildConfig(true));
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

  const selectedProvider = providerInfo(formData.provider);
  const agentModel = agentCatalog?.models.find((m) => m.id === (formData.model || agentCatalog.defaultModel));
  const agentModelIsCustom = customAgentModel || (!!formData.model && !!agentCatalog && !agentCatalog.models.some((m) => m.id === formData.model));
  const listedEfforts = agentModel?.efforts ?? agentCatalog?.efforts ?? [];
  // An effort already saved stays selectable when the catalogue did not load or no longer lists it.
  const agentEfforts = formData.reasoningEffort && !listedEfforts.includes(formData.reasoningEffort)
    ? [...listedEfforts, formData.reasoningEffort]
    : listedEfforts;
  const agentDefault = agentCatalog?.models.find((m) => m.id === agentCatalog.defaultModel);
  const setMetadata = (field: 'access' | 'directory', value: string) => {
    setFormData((prev) => ({ ...prev, metadata: { ...(prev.metadata ?? {}), [field]: value } }));
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: '' }));
  };
  const preset = presetAt(formData.provider, formData.baseUrl);
  const keyRequired = requiresApiKey(formData.provider, formData.baseUrl);
  /** The model list waits for a key: the field says so until one is entered. */
  const needsKeyForModels = !!selectedProvider?.models && keyRequired;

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
              setFormData((prev) => ({ ...prev, provider: v as ConnectionConfig['provider'], baseUrl: baseUrlAfterProviderChange(prev.baseUrl, prev.provider, v) }));
              if (errors.provider || errors.baseUrl) setErrors((prev) => ({ ...prev, provider: '', baseUrl: '' }));
              // OpenAI's own endpoint serves its newest models on the Responses API.
              if (!connection && v === 'openai' && !formData.wireApi) handleInputChange('wireApi', 'responses');
            }}
            options={selectableProviders.map((p) => ({
              value: p.value,
              // The servers it covers are named, so a user looking for Ollama finds it here.
              label: p.presets ? `${p.label} (${p.presets.map((x) => x.label).join(', ')}, …)` : p.label,
            }))}
            placeholder="Select a provider"
            disabled={isLoading || selectableProviders.length < 2}
          />
          {errors.provider && <span className={styles.error}>{errors.provider}</span>}
          {connection && (
            <div className={styles.helpText}>
              {isAgentProvider(connection.provider)
                ? 'A CLI connection stays a CLI connection: chats on it hold a CLI session. Create a new connection for a text provider.'
                : 'A text connection cannot become a CLI connection: its chats, personas and workflows need a model endpoint. Create a new connection for a coding agent.'}
            </div>
          )}
        </div>

        {isAgent && (
          <>
            <div className={styles.helpText}>{agentForm?.intro}</div>
            {agentForm?.terms && <div className={styles.helpText}>{agentForm.terms}</div>}

            <div className={styles.formGroup}>
              <label htmlFor="agentModel" className={styles.label}>
                Model
              </label>
              <Select
                id="agentModel"
                value={agentModelIsCustom ? CUSTOM_MODEL : formData.model || ''}
                onChange={(v) => {
                  setCustomAgentModel(v === CUSTOM_MODEL);
                  handleInputChange('model', v === CUSTOM_MODEL ? '' : v || undefined);
                  // Effort levels differ by model: one the new model lacks would be refused.
                  const next = agentCatalog?.models.find((m) => m.id === (v || agentCatalog.defaultModel));
                  if (formData.reasoningEffort && next?.efforts && !next.efforts.includes(formData.reasoningEffort)) {
                    handleInputChange('reasoningEffort', undefined);
                  }
                }}
                options={[
                  { value: '', label: agentDefault ? `${defaultLabel} · ${agentDefault.name}` : defaultLabel },
                  ...(agentCatalog?.models ?? []).map((m) => ({ value: m.id, label: m.name })),
                  { value: CUSTOM_MODEL, label: 'Custom model ID…' },
                ]}
                placeholder={defaultLabel}
                disabled={isLoading}
              />
              {agentModelIsCustom && (
                <input
                  type="text"
                  id="agentModelCustom"
                  aria-label="Custom model ID"
                  value={formData.model || ''}
                  maxLength={200}
                  onChange={(e) => handleInputChange('model', e.target.value)}
                  className={`${styles.input} ${errors.model ? styles.inputError : ''}`}
                  placeholder="Exact model ID the agent accepts"
                  disabled={isLoading}
                />
              )}
              {errors.model && <span className={styles.error}>{errors.model}</span>}
              <div className={styles.helpText}>
                {!agentCatalog ? 'Loading the models…' : agentCatalog.warning ?? 'The model new chats on this connection start with. A chat can change it while it runs.'}
              </div>
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="agentEffort" className={styles.label}>
                Effort
              </label>
              <Select
                id="agentEffort"
                value={formData.reasoningEffort ?? ''}
                onChange={(v) => handleInputChange('reasoningEffort', v || undefined)}
                options={[
                  { value: '', label: agentModel?.defaultEffort ? `Model default · ${agentModel.defaultEffort}` : 'Model default' },
                  ...agentEfforts.map((e) => ({ value: e, label: effortLabel(e) })),
                ]}
                placeholder="Model default"
                disabled={isLoading}
              />
              <div className={styles.helpText}>
                {agentCatalog && agentEfforts.length === 0
                  ? 'No effort levels are listed for this model.'
                  : 'How hard the model thinks. The levels depend on the model.'}
              </div>
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="agentDirectory" className={styles.label}>
                Working directory (optional)
              </label>
              <DirectoryPicker
                id="agentDirectory"
                value={formData.metadata?.directory ?? ''}
                onChange={(v) => setMetadata('directory', v)}
                placeholder="Empty: the project's default directory"
                disabled={isLoading}
              />
              {errors.directory && <span className={styles.error}>{errors.directory}</span>}
              <div className={styles.helpText}>
                An absolute path on the server. Left empty, a chat works in its project&apos;s default
                directory. A chat started with a directory of its own uses that one.
              </div>
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="agentAccess" className={styles.label}>
                Access
              </label>
              <Select
                id="agentAccess"
                value={formData.metadata?.access === 'read-only' ? 'read-only' : 'workspace-write'}
                onChange={(v) => setMetadata('access', v)}
                options={[
                  { value: 'workspace-write', label: 'May change files in the working directory' },
                  { value: 'read-only', label: 'Read only' },
                ]}
                disabled={isLoading}
              />
              <div className={styles.helpText}>{agentForm?.readOnly}</div>
            </div>
          </>
        )}

        {!isAgent && (
        <>
        {selectedProvider?.apiKey && (
          <div className={styles.formGroup}>
            <label htmlFor="apiKey" className={styles.label}>
              API Key {keyRequired ? '*' : '(optional)'}
            </label>
            <input
              type="password"
              id="apiKey"
              autoComplete="new-password"
              value={newKey}
              onChange={(e) => {
                setNewKey(e.target.value);
                if (errors.apiKey) setErrors((prev) => ({ ...prev, apiKey: '' }));
              }}
              className={`${styles.input} ${errors.apiKey ? styles.inputError : ''}`}
              placeholder={
                savedKey
                  ? 'Key stored: type to replace it'
                  : keyRequired
                    ? `Enter ${preset?.label ?? selectedProvider.label} API key`
                    : 'Leave empty if the server takes no key'
              }
              aria-describedby={savedKey ? 'apiKeyStored' : undefined}
              disabled={isLoading}
            />
            {savedKey && (
              <div id="apiKeyStored" className={styles.helpText}>
                {newKey ? 'Saving replaces the stored key with this one.' : 'A key is stored with this connection. Leave the box empty to keep it.'}
              </div>
            )}
            {errors.apiKey && <span className={styles.error}>{errors.apiKey}</span>}
          </div>
        )}

        {selectedProvider?.presets && (
          <div className={styles.formGroup}>
            <label htmlFor="baseUrlPreset" className={styles.label}>
              Server
            </label>
            <Select
              id="baseUrlPreset"
              value={preset?.id ?? ''}
              onChange={(v) => {
                const next = selectedProvider.presets?.find((p) => p.id === v);
                // "Other" empties a preset's address for the user's own; a typed one stays.
                if (next || preset) handleInputChange('baseUrl', next?.baseUrl ?? '');
              }}
              options={[
                { value: '', label: 'Other: type its base URL' },
                ...selectedProvider.presets.map((p) => ({ value: p.id, label: `${p.label} · ${p.baseUrl}` })),
              ]}
              disabled={isLoading}
            />
            <div className={styles.helpText}>
              Fills in the usual address of a known server. For one on another machine or port, or
              any other server that speaks the OpenAI API (llama.cpp, vLLM, a gateway), type its base URL.
            </div>
          </div>
        )}

        {selectedProvider?.baseUrl && (
          <div className={styles.formGroup}>
            <label htmlFor="baseUrl" className={styles.label}>
              Base URL {selectedProvider.baseUrl === 'required' ? '*' : '(optional — custom endpoint)'}
            </label>
            <input
              type="url"
              id="baseUrl"
              value={formData.baseUrl || ''}
              onChange={(e) => handleInputChange('baseUrl', e.target.value)}
              className={`${styles.input} ${errors.baseUrl ? styles.inputError : ''}`}
              placeholder={
                selectedProvider.baseUrl === 'required'
                  ? `Enter ${selectedProvider.label} base URL`
                  : `Leave blank for the default ${selectedProvider.label} endpoint`
              }
              disabled={isLoading}
            />
            {errors.baseUrl && <span className={styles.error}>{errors.baseUrl}</span>}
          </div>
        )}

        <div className={styles.formGroup}>
          <label htmlFor="model" className={styles.label}>
            Model{' '}
            {selectedProvider?.requiresModel ? '*' : ''}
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
                  : needsKeyForModels
                    ? 'Enter API key first to load available models'
                    : 'Enter model name (e.g., gpt-5, llama2)'
              }
              disabled={isLoading || (needsKeyForModels && isLoadingModels)}
            />
          )}
          {needsKeyForModels && !newKey && !savedKey && (
            <div className={styles.helpText}>
              Enter your API key to automatically load available models
            </div>
          )}
          {errors.model && <span className={styles.error}>{errors.model}</span>}
        </div>

        {selectedProvider?.openaiFamily && (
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
          <label htmlFor="stallTimeout" className={styles.label}>
            Stall timeout (ms, optional)
          </label>
          <input
            type="number"
            id="stallTimeout"
            value={formData.stallTimeout ?? ''}
            placeholder="auto (from timeout)"
            onChange={(e) => {
              const raw = e.target.value.trim();
              const parsed = raw === '' ? undefined : parseInt(raw, 10);
              handleInputChange(
                'stallTimeout',
                parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
              );
            }}
            className={`${styles.input} ${errors.stallTimeout ? styles.inputError : ''}`}
            min="1000"
            step="1000"
            disabled={isLoading}
          />
          {errors.stallTimeout && <span className={styles.error}>{errors.stallTimeout}</span>}
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
            How long a streaming answer may send nothing before the request is aborted and
            retried. The first token gets a longer allowance: 5× this on a local endpoint,
            2× on a hosted one (at least 10 and 2 minutes). Leave empty to derive it from
            the timeout above (at least 60 seconds).
          </div>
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
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
            Override the model-name lookup. Required for local servers (llama.cpp,
            LM Studio, Ollama) so proactive context compaction can trigger before the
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
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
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
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
            How many workflows may run at once on this connection (more wait their turn), and
            how many elements a parallel-enabled Foreach loop may process at once. Size it to what the server can genuinely serve concurrently (e.g.
            llama.cpp <code>--parallel</code> slots). Leave blank for one at a time.
          </div>
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="fallbackConnectionId" className={styles.label}>
            Fallback connection (optional)
          </label>
          <Select
            id="fallbackConnectionId"
            value={formData.fallbackConnectionId ?? ''}
            onChange={(v) => handleInputChange('fallbackConnectionId', v || undefined)}
            options={[{ value: '', label: 'None' }, ...fallbackOptions]}
            disabled={isLoading}
          />
          <div className={styles.helpText}>
            Answers when this connection fails (no response, out of credit, a refused key) or is
            deactivated. This connection is tested in the background and takes over again once it answers.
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
                value={formData.retryPolicy?.maxRetries ?? 3}
                onChange={(e) => handleRetryPolicyChange('maxRetries', wholeOr(e.target.value, 3))}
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
                value={formData.retryPolicy?.initialDelay ?? 1000}
                onChange={(e) => handleRetryPolicyChange('initialDelay', wholeOr(e.target.value, 1000))}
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
        </>
        )}

        {errors.general && <div className={styles.errorBanner}>{errors.general}</div>}

        {testResult && (
          <div
            className={`${styles.testResult} ${testResult.success ? styles.testSuccess : styles.testError}`}
          >
            {isAgent
              ? `${testResult.success ? '✓' : '✗'} ${testResult.response ?? testResult.error ?? ''}`
              : testResult.success
              ? `✓ Connection test successful — the model replied${
                  testResult.response ? `: “${testResult.response}”` : ''
                }`
              : `✗ Connection test failed: ${testResult.error}`}
            {!isAgent && testResult.success && testResult.modalities && (
              <div className={styles.modalityLine}>
                {`Input modalities — image: ${modalityLabel(testResult.modalities.image)}, audio: ${modalityLabel(testResult.modalities.audio)}`}
                {testResult.modalities.probedAt
                  ? ` (probed ${new Date(testResult.modalities.probedAt).toLocaleString()})`
                  : ''}
              </div>
            )}
          </div>
        )}
        {!isAgent && !testResult && connection?.modalities && (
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
              {isTesting ? (isAgent ? 'Checking...' : 'Testing...') : isAgent ? 'Check sign-in' : 'Test Connection'}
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
