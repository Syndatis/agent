import { ConnectionConfig } from '@syndatis-agent/core/types';
import { usableTextConnections } from '@syndatis-agent/core/types/connection';
import React, { useState, useEffect, useMemo } from 'react';

import { generateSystemPrompt, getDefaultNativeConnection } from '../lib/api';

import Select from './Select';
import styles from './SystemPromptGenerator.module.css';

export interface SystemPromptGeneratorProps {
  connections: ConnectionConfig[];
  selectedMcpServers: string[];
  onPromptGenerated: (prompt: string) => void;
  isLoading?: boolean;
}

interface GenerationState {
  isGenerating: boolean;
  generatedPrompt: string;
  error: string | null;
}

const SystemPromptGenerator: React.FC<SystemPromptGeneratorProps> = ({
  connections,
  selectedMcpServers,
  onPromptGenerated,
  isLoading = false,
}) => {
  const [query, setQuery] = useState('');
  const [selectedConnectionId, setSelectedConnectionId] = useState('');
  const [generationState, setGenerationState] = useState<GenerationState>({
    isGenerating: false,
    generatedPrompt: '',
    error: null,
  });

  // Generating runs an executor: Claude Code, Codex and deactivated
  // connections cannot. The default native connection is picked first.
  const usable = useMemo(
    () => usableTextConnections(connections),
    [connections],
  );
  useEffect(() => {
    if (usable.some((c) => c.id === selectedConnectionId)) return;
    let alive = true;
    getDefaultNativeConnection()
      .then((d) => d?.effectiveId ?? null, () => null)
      .then((id) => {
        if (!alive) return;
        setSelectedConnectionId((usable.find((c) => c.id === id) ?? usable[0])?.id ?? '');
      });
    return () => {
      alive = false;
    };
  }, [usable, selectedConnectionId]);

  const handleGenerate = async () => {
    if (!query.trim() || !selectedConnectionId || generationState.isGenerating) return;

    setGenerationState({
      isGenerating: true,
      generatedPrompt: '',
      error: null,
    });

    try {
      const prompt = await generateSystemPrompt(
        query.trim(),
        selectedConnectionId,
        selectedMcpServers,
      );
      setGenerationState({
        isGenerating: false,
        generatedPrompt: prompt,
        error: null,
      });
    } catch (error) {
      setGenerationState({
        isGenerating: false,
        generatedPrompt: '',
        error: error instanceof Error ? error.message : 'Failed to generate prompt',
      });
    }
  };

  const handleAcceptPrompt = () => {
    if (generationState.generatedPrompt.trim()) {
      onPromptGenerated(generationState.generatedPrompt.trim());
      setQuery('');
      setGenerationState({
        isGenerating: false,
        generatedPrompt: '',
        error: null,
      });
    }
  };

  const handleEditPrompt = (editedPrompt: string) => {
    setGenerationState((prev) => ({
      ...prev,
      generatedPrompt: editedPrompt,
    }));
  };

  return (
    <div className={styles.generatorContainer}>
      <h3 className={styles.title}>System Prompt Generator</h3>

      <div className={styles.generatorForm}>
        <div className={styles.formGroup}>
          <label htmlFor="query" className={styles.label}>
            What kind of persona do you need?
          </label>
          <textarea
            id="query"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className={styles.textarea}
            placeholder="e.g., Write me a system prompt for a researcher with access to search and wikipedia tools"
            rows={4}
            disabled={isLoading || generationState.isGenerating}
          />
          <div className={styles.helpText}>
            Describe the persona's role, capabilities, and any specific tools or behaviors needed
          </div>
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="connection" className={styles.label}>
            Generation Connection
          </label>
          <Select
            id="connection"
            value={selectedConnectionId}
            onChange={setSelectedConnectionId}
            options={usable.map((c) => ({ value: c.id, label: `${c.name} (${c.provider})` }))}
            disabled={isLoading || generationState.isGenerating}
            emptyLabel="No connections configured"
          />
        </div>

        {selectedMcpServers.length > 0 && (
          <div className={styles.mcpInfo}>
            <div className={styles.mcpLabel}>MCP Servers:</div>
            <div className={styles.mcpList}>{selectedMcpServers.join(', ')}</div>
            <div className={styles.helpText}>
              Tool descriptions will be automatically included in the generated prompt
            </div>
          </div>
        )}

        <div className={styles.buttonGroup}>
          <button
            type="button"
            onClick={handleGenerate}
            disabled={
              !query.trim() || !selectedConnectionId || isLoading || generationState.isGenerating
            }
            className={`${styles.button} ${styles.generateButton}`}
          >
            {generationState.isGenerating ? 'Generating...' : 'Generate Prompt'}
          </button>
        </div>

        {generationState.error && (
          <div className={styles.errorBanner}>{generationState.error}</div>
        )}

        {generationState.generatedPrompt && (
          <div className={styles.generatedPromptSection}>
            <div className={styles.sectionHeader}>
              <h4 className={styles.sectionTitle}>Generated Prompt</h4>
              <div className={styles.promptActions}>
                <button
                  type="button"
                  onClick={handleAcceptPrompt}
                  className={`${styles.button} ${styles.acceptButton}`}
                >
                  Use This Prompt
                </button>
              </div>
            </div>

            <div className={styles.promptPreview}>
              <textarea
                value={generationState.generatedPrompt}
                onChange={(e) => handleEditPrompt(e.target.value)}
                className={`${styles.textarea} ${styles.promptTextarea}`}
                rows={12}
                placeholder="Generated prompt will appear here"
              />
            </div>

            <div className={styles.promptStats}>
              <span className={styles.stat}>
                Characters: {generationState.generatedPrompt.length}
              </span>
              <span className={styles.stat}>
                Words: {generationState.generatedPrompt.split(/\s+/).length}
              </span>
              <span className={styles.stat}>
                Lines: {generationState.generatedPrompt.split('\n').length}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default SystemPromptGenerator;
