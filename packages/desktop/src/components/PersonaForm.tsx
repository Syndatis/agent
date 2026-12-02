import AutoFixHigh from '@mui/icons-material/AutoFixHigh';
import { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import { ConnectionConfig, isConnectionActive, isTextConnection } from '@syndatis-agent/core/types/connection';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import React, { useState, useEffect } from 'react';

import { useReportDirty } from '../hooks/useDiscardGuard';
import {
  type NativePluginManifest,
  getMcpServers,
  getNativePlugins,
  getPersonaPrompt,
  listWorkflows,
} from '../lib/api';
import { sameValue } from '../lib/same-value';

import { DelimitedInput, formatCommaList, parseCommaList } from './DelimitedInput';
import McpServerConfirmation from './McpServerConfirmation';
import MultiSelect from './MultiSelect';
import styles from './PersonaForm.module.css';
import Select from './Select';
import WorkflowToolsPicker, {
  type WorkflowPins,
  buildWorkflowToolSpecs,
  pinsFromSpecs,
} from './WorkflowToolsPicker';

export interface PersonaFormProps {
  persona?: PersonaConfig | null;
  connections: ConnectionConfig[];
  availableToolHandlers?: string[];
  onSave: (config: PersonaConfig) => Promise<void>;
  onCancel: () => void;
  onGeneratePrompt?: (mcpServers: string[]) => void;
  /** A prompt the generator made; it replaces the prompt in the form when it changes. */
  generatedPrompt?: string | null;
  isLoading?: boolean;
  /** Told whether the form holds edits that are not saved, and false once it closes. */
  onDirtyChange?: (dirty: boolean) => void;
}

interface FormErrors {
  [key: string]: string;
}

const PersonaForm: React.FC<PersonaFormProps> = ({
  persona,
  connections,
  availableToolHandlers = [],
  onSave,
  onCancel,
  onGeneratePrompt,
  generatedPrompt,
  isLoading = false,
  onDirtyChange,
}) => {
  const [formData, setFormData] = useState<Partial<PersonaConfig>>({
    id: '',
    name: '',
    description: '',
    mcpServers: [],
    systemPrompt: '',
    promptFile: '',
    toolHandler: '',
    fileSizeLimit: 10 * 1024 * 1024,
    allowedFileTypes: [],
    connectionId: '',
    metadata: {},
  });

  const [errors, setErrors] = useState<FormErrors>({});
  const [availableMcpServers, setAvailableMcpServers] = useState<string[]>([]);
  const [isLoadingMcpServers, setIsLoadingMcpServers] = useState(false);
  const [showMcpConfirmation, setShowMcpConfirmation] = useState(false);
  const [availableNativePlugins, setAvailableNativePlugins] = useState<NativePluginManifest[]>([]);
  const [availableWorkflows, setAvailableWorkflows] = useState<
    Array<{ id: string; config: StateGraphConfig }>
  >([]);
  // Persona's attached workflow tools: selected ids + pinned param values.
  const [workflowIds, setWorkflowIds] = useState<Set<string>>(new Set());
  const [workflowPins, setWorkflowPins] = useState<WorkflowPins>({});
  /** What the form opened with (its prompt read from file included), to tell an edit from an untouched form. */
  const [baseline, setBaseline] = useState<{ form: Partial<PersonaConfig>; ids: Set<string>; pins: WorkflowPins } | null>(null);
  useReportDirty(
    baseline !== null && !sameValue(baseline, { form: formData, ids: workflowIds, pins: workflowPins }),
    onDirtyChange,
  );

  useEffect(() => {
    const loadMcpServers = async () => {
      try {
        setIsLoadingMcpServers(true);
        const servers = await getMcpServers();
        setAvailableMcpServers(servers.map((s) => s.name));
      } catch (err) {
        console.error('Failed to load MCP servers:', err);
        setAvailableMcpServers([]);
      } finally {
        setIsLoadingMcpServers(false);
      }
    };
    loadMcpServers();
    getNativePlugins()
      .then(setAvailableNativePlugins)
      .catch(() => setAvailableNativePlugins([]));
    listWorkflows()
      .then(setAvailableWorkflows)
      .catch(() => setAvailableWorkflows([]));
  }, []);

  useEffect(() => {
    const loadPersonaData = async () => {
      if (persona) {
        setFormData(persona);
        const seeded = pinsFromSpecs(persona.workflows);
        setWorkflowIds(seeded.ids);
        setWorkflowPins(seeded.pins);
        setBaseline({ form: persona, ids: seeded.ids, pins: seeded.pins });

        if (persona.promptFile && !persona.systemPrompt && persona.id) {
          try {
            const prompt = await getPersonaPrompt(persona.id);
            if (prompt) {
              setFormData((prev) => ({ ...prev, systemPrompt: prompt }));
              setBaseline((prev) => (prev ? { ...prev, form: { ...prev.form, systemPrompt: prompt } } : prev));
            }
          } catch (error) {
            console.error('Error loading prompt from file:', error);
          }
        }
      } else {
        const blank: Partial<PersonaConfig> = {
          id: '',
          name: '',
          description: '',
          mcpServers: [],
          nativePlugins: [],
          systemPrompt: '',
          promptFile: '',
          toolHandler: '',
          fileSizeLimit: 10 * 1024 * 1024,
          allowedFileTypes: [],
          connectionId: '',
          metadata: {},
        };
        setFormData(blank);
        setWorkflowIds(new Set());
        setWorkflowPins({});
        setBaseline({ form: blank, ids: new Set(), pins: {} });
      }
      setErrors({});
    };

    loadPersonaData();
  }, [persona]);

  useEffect(() => {
    if (generatedPrompt) {
      setFormData((prev) => ({ ...prev, systemPrompt: generatedPrompt }));
      if (errors.systemPrompt) {
        setErrors((prev) => ({ ...prev, systemPrompt: '' }));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generatedPrompt]);

  const handleInputChange = (field: keyof PersonaConfig, value: unknown) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) {
      setErrors((prev) => ({ ...prev, [field]: '' }));
    }
  };

  const handleMcpServersChange = (selectedServers: string[]) => {
    setFormData((prev) => ({ ...prev, mcpServers: selectedServers }));
  };

  const validateForm = (): boolean => {
    const newErrors: FormErrors = {};

    if (!formData.name?.trim()) {
      newErrors.name = 'Persona name is required';
    }

    if (!formData.connectionId) {
      newErrors.connection = 'Connection is required';
    }

    if (!formData.systemPrompt?.trim()) {
      newErrors.systemPrompt = 'System prompt is required';
    }

    if (formData.fileSizeLimit && formData.fileSizeLimit <= 0) {
      newErrors.fileSizeLimit = 'File size limit must be a positive number';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!validateForm()) return;

    try {
      const workflows = buildWorkflowToolSpecs(workflowIds, workflowPins, availableWorkflows);
      // On an edit a cleared field goes out as null, which the server reads as
      // "remove it"; a key left out would keep the stored value.
      const unset = (persona ? null : undefined) as undefined;
      const config: PersonaConfig = {
        id: formData.id || '',
        name: formData.name || '',
        description: formData.description || '',
        mcpServers: formData.mcpServers || [],
        nativePlugins: formData.nativePlugins || [],
        workflows,
        systemPrompt: formData.systemPrompt || undefined,
        toolHandler: formData.toolHandler || unset,
        fileSizeLimit: formData.fileSizeLimit || 10 * 1024 * 1024,
        allowedFileTypes: formData.allowedFileTypes || [],
        connectionId: formData.connectionId || undefined,
        metadata: formData.metadata || {},
      };

      await onSave(config);
    } catch (error) {
      setErrors({
        general: error instanceof Error ? error.message : 'Failed to save persona',
      });
    }
  };

  const handleGeneratePromptClick = () => {
    if (!onGeneratePrompt) return;
    setShowMcpConfirmation(true);
  };

  const handleConfirmGeneratePrompt = () => {
    if (!onGeneratePrompt) return;
    const selectedServers = formData.mcpServers || [];
    onGeneratePrompt(selectedServers);
    setShowMcpConfirmation(false);
  };

  const handleCancelGeneratePrompt = () => {
    setShowMcpConfirmation(false);
  };

  const selectedConnection = connections.find((conn) => conn.id === formData.connectionId);

  return (
    <div className={styles.formContainer}>
      <h2 className={styles.title}>{persona ? 'Edit Persona' : 'New Persona'}</h2>

      <form onSubmit={handleSubmit} className={styles.form}>
        <div className={styles.formGroup}>
          <label htmlFor="name" className={styles.label}>
            Persona Name *
          </label>
          <input
            type="text"
            id="name"
            value={formData.name || ''}
            onChange={(e) => handleInputChange('name', e.target.value)}
            className={`${styles.input} ${errors.name ? styles.inputError : ''}`}
            placeholder="Enter persona name"
            disabled={isLoading}
          />
          {errors.name && <span className={styles.error}>{errors.name}</span>}
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="description" className={styles.label}>
            Description
          </label>
          <textarea
            id="description"
            value={formData.description || ''}
            onChange={(e) => handleInputChange('description', e.target.value)}
            className={styles.textarea}
            placeholder="Describe what this persona does"
            rows={3}
            disabled={isLoading}
          />
        </div>

        <div className={styles.formSection}>
          <h3 className={styles.sectionTitle}>Connection Configuration</h3>

          <div className={styles.formGroup}>
            <label htmlFor="connectionId" className={styles.label}>
              Connection *
            </label>
            <Select
              id="connectionId"
              value={formData.connectionId || ''}
              onChange={(v) => handleInputChange('connectionId', v)}
              // A persona needs an executor: agent connections (Claude Code, Codex, Antigravity, Mistral Agents) are not offered.
              // One already pinned stays listed, so the form shows what is saved.
              options={connections.filter((c) => isTextConnection(c) || c.id === formData.connectionId).map((c) => ({ value: c.id, label: `${c.name} (${c.provider})${isTextConnection(c) ? '' : ' — CLI, cannot run a persona'}${isConnectionActive(c) ? '' : ' — inactive'}` }))}
              placeholder="Select a connection"
              disabled={isLoading}
              emptyLabel="No connections configured"
            />
            {errors.connection && <span className={styles.error}>{errors.connection}</span>}
          </div>

          {selectedConnection && (
            <div className={styles.connectionInfo}>
              <div className={styles.connectionDetail}>
                <span className={styles.connectionLabel}>Provider:</span>
                <span className={styles.connectionValue}>{selectedConnection.provider}</span>
              </div>
              {selectedConnection.model && (
                <div className={styles.connectionDetail}>
                  <span className={styles.connectionLabel}>Model:</span>
                  <span className={styles.connectionValue}>{selectedConnection.model}</span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="mcpServers" className={styles.label}>
            MCP Servers
          </label>
          {isLoadingMcpServers ? (
            <div className={styles.loadingText}>Loading MCP servers...</div>
          ) : availableMcpServers.length > 0 ? (
            <MultiSelect
              id="mcpServers"
              values={formData.mcpServers || []}
              onChange={handleMcpServersChange}
              options={availableMcpServers.map((s) => ({ value: s, label: s }))}
              placeholder="Select MCP servers"
              disabled={isLoading}
            />
          ) : (
            <div className={styles.noServersText}>
              No MCP servers configured. Add servers via the MCP Editor.
            </div>
          )}
          <div className={styles.helpText}>
            Select MCP servers this persona has access to.
          </div>
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="nativePlugins" className={styles.label}>
            Native Plugins
          </label>
          {availableNativePlugins.length > 0 ? (
            <MultiSelect
              id="nativePlugins"
              values={formData.nativePlugins || []}
              onChange={(v) => handleInputChange('nativePlugins', v)}
              options={availableNativePlugins.map((p) => ({
                value: p.name,
                label: p.tools.length > 0 ? `${p.name} — ${p.tools.map((t) => t.name).join(', ')}` : p.name,
              }))}
              placeholder="Select native plugins"
              disabled={isLoading}
            />
          ) : (
            <div className={styles.noServersText}>No native plugins available.</div>
          )}
          <div className={styles.helpText}>
            In-process tool plugins (file-system, shell, web access) this persona loads.
          </div>
        </div>

        <div className={`${styles.formGroup} ${styles.fullWidth}`}>
          <label className={styles.label}>Workflow Tools</label>
          <WorkflowToolsPicker
            workflows={availableWorkflows}
            connections={connections}
            selectedIds={workflowIds}
            onToggle={(id) =>
              setWorkflowIds((prev) => {
                const next = new Set(prev);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            pins={workflowPins}
            onSetPin={(wf, name, value) =>
              setWorkflowPins((prev) => ({ ...prev, [wf]: { ...(prev[wf] ?? {}), [name]: value } }))
            }
            onUnsetPin={(wf, name) =>
              setWorkflowPins((prev) => {
                const next = { ...(prev[wf] ?? {}) };
                delete next[name];
                return { ...prev, [wf]: next };
              })
            }
            hint="Workflows this persona exposes to the chat as inline tools. Pin default parameters; the project directory is filled in automatically."
          />
        </div>

        <div className={styles.formSection}>
          <h3 className={styles.sectionTitle}>System Prompt</h3>

          <div className={styles.formGroup}>
            <div className={styles.promptHeader}>
              <label htmlFor="systemPrompt" className={styles.label}>
                System Prompt *
              </label>
              {onGeneratePrompt && (
                <button
                  type="button"
                  onClick={handleGeneratePromptClick}
                  disabled={isLoading || !formData.connectionId}
                  className={`${styles.generateButton} ${!formData.connectionId ? styles.disabled : ''}`}
                  title={
                    !formData.connectionId
                      ? 'Select a connection first to generate prompts'
                      : 'Generate system prompt using AI and selected MCP servers'
                  }
                >
                  <AutoFixHigh className={styles.buttonIcon} />
                  <span className={styles.buttonText}>Generate Prompt</span>
                </button>
              )}
            </div>
            <textarea
              id="systemPrompt"
              value={formData.systemPrompt || ''}
              onChange={(e) => handleInputChange('systemPrompt', e.target.value)}
              className={`${styles.textarea} ${styles.largeTextarea} ${errors.systemPrompt ? styles.inputError : ''}`}
              placeholder="Enter the system prompt for this persona. The prompt will be automatically saved to a file for easier management."
              rows={12}
              disabled={isLoading}
            />
            {errors.systemPrompt && <span className={styles.error}>{errors.systemPrompt}</span>}
            <div className={styles.helpText}>
              Your system prompt will be automatically saved to a separate file in the persona's
              directory for easy editing and version control.
            </div>
          </div>
        </div>

        <div className={styles.formSection}>
          <h3 className={styles.sectionTitle}>Advanced Configuration</h3>

          <div className={styles.formGroup}>
            <label htmlFor="toolHandler" className={styles.label}>
              Tool Handler
            </label>
            {availableToolHandlers.length > 0 ? (
              <Select
                id="toolHandler"
                value={formData.toolHandler || ''}
                onChange={(v) => handleInputChange('toolHandler', v)}
                options={[
                  { value: '', label: 'No tool handler (default)' },
                  ...availableToolHandlers.map((h) => ({ value: h, label: h })),
                ]}
                disabled={isLoading}
              />
            ) : (
              <input
                type="text"
                id="toolHandler"
                value={formData.toolHandler || ''}
                onChange={(e) => handleInputChange('toolHandler', e.target.value)}
                className={styles.input}
                placeholder="Optional custom tool handler"
                disabled={isLoading}
              />
            )}
            <div className={styles.helpText}>
              {availableToolHandlers.length > 0
                ? 'Select a tool handler or leave empty for default behavior'
                : 'Enter a custom tool handler name or leave empty for default'}
            </div>
          </div>

          <div className={styles.formRow}>
            <div className={styles.formGroup}>
              <label htmlFor="fileSizeLimit" className={styles.label}>
                File Size Limit (bytes)
              </label>
              <input
                type="number"
                id="fileSizeLimit"
                value={formData.fileSizeLimit || 10 * 1024 * 1024}
                onChange={(e) =>
                  handleInputChange('fileSizeLimit', parseInt(e.target.value) || 10 * 1024 * 1024)
                }
                className={`${styles.input} ${errors.fileSizeLimit ? styles.inputError : ''}`}
                min="1024"
                step="1024"
                disabled={isLoading}
              />
              {errors.fileSizeLimit && <span className={styles.error}>{errors.fileSizeLimit}</span>}
            </div>
          </div>

          <div className={styles.formGroup}>
            <label htmlFor="allowedFileTypes" className={styles.label}>
              Allowed File Types
            </label>
            <DelimitedInput
              id="allowedFileTypes"
              value={formData.allowedFileTypes ?? []}
              parse={parseCommaList}
              format={formatCommaList}
              onChange={(allowedFileTypes) => setFormData((prev) => ({ ...prev, allowedFileTypes }))}
              className={styles.input}
              placeholder="Enter file extensions (comma-separated, e.g., .txt, .pdf, .docx)"
              disabled={isLoading}
            />
            <div className={styles.helpText}>
              Comma-separated list of allowed file extensions
            </div>
          </div>
        </div>

        {errors.general && <div className={styles.errorBanner}>{errors.general}</div>}

        <div className={styles.buttonGroup}>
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
              {isLoading ? 'Saving...' : 'Save Persona'}
            </button>
          </div>
        </div>
      </form>

      {showMcpConfirmation && (
        <McpServerConfirmation
          selectedServers={formData.mcpServers || []}
          onConfirm={handleConfirmGeneratePrompt}
          onCancel={handleCancelGeneratePrompt}
        />
      )}
    </div>
  );
};

export default PersonaForm;
