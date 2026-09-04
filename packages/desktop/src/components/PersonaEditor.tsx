import ArrowBack from '@mui/icons-material/ArrowBack';
import AutoFixHigh from '@mui/icons-material/AutoFixHigh';
import { getAvailableToolHandlers } from '@syndatis-agent/core/lib/tool-handler-names';
import { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React, { useState, useEffect } from 'react';

import styles from './PersonaEditor.module.css';
import PersonaForm from './PersonaForm';
import PersonaList from './PersonaList';
import SystemPromptGenerator from './SystemPromptGenerator';

export type PersonaEditorMode = 'list' | 'create' | 'edit';

export interface PersonaEditorProps {
  personas: PersonaConfig[];
  connections: ConnectionConfig[];
  onSavePersona: (config: PersonaConfig) => Promise<void>;
  onDeletePersona: (personaId: string) => Promise<void>;
  onDuplicatePersona: (personaId: string) => Promise<void>;
  onClose?: () => void;
  isLoading?: boolean;
  error?: string | null;
  onGeneratePrompt?: (mcpServers: string[]) => void;
  onPromptReceived?: (prompt: string) => void;
  generatedPrompt?: string | null;
}

const PersonaEditor: React.FC<PersonaEditorProps> = ({
  personas,
  connections,
  onSavePersona,
  onDeletePersona,
  onDuplicatePersona,
  onClose: _onClose,
  isLoading = false,
  error = null,
  onGeneratePrompt,
  onPromptReceived,
  generatedPrompt,
}) => {
  const [mode, setMode] = useState<PersonaEditorMode>('list');
  const [selectedPersona, setSelectedPersona] = useState<PersonaConfig | null>(null);
  const [showPromptGenerator, setShowPromptGenerator] = useState(false);
  const [availableToolHandlers, setAvailableToolHandlers] = useState<string[]>([]);

  useEffect(() => {
    setAvailableToolHandlers(getAvailableToolHandlers());
  }, []);

  useEffect(() => {
    if (selectedPersona && mode === 'edit') {
      const updatedPersona = personas.find((p) => p.id === selectedPersona.id);
      if (updatedPersona) {
        setSelectedPersona(updatedPersona);
      }
    }
  }, [personas, selectedPersona, mode]);

  const handleCreateNew = () => {
    setSelectedPersona(null);
    setMode('create');
  };

  const handleEdit = (persona: PersonaConfig) => {
    setSelectedPersona(persona);
    setMode('edit');
  };

  const handleSave = async (config: PersonaConfig) => {
    try {
      await onSavePersona(config);
      setMode('list');
      setSelectedPersona(null);
      setShowPromptGenerator(false);
    } catch (err) {
      console.error('Failed to save persona:', err);
    }
  };

  const handleCancel = () => {
    setMode('list');
    setSelectedPersona(null);
    setShowPromptGenerator(false);
  };

  const handlePromptGenerated = (prompt: string) => {
    if (selectedPersona) {
      setSelectedPersona({
        ...selectedPersona,
        systemPrompt: prompt,
        promptFile: undefined,
      });
    }
  };

  const handleBackToList = () => {
    setMode('list');
    setSelectedPersona(null);
    setShowPromptGenerator(false);
  };

  const currentPersona = mode === 'edit' ? selectedPersona : null;
  const selectedMcpServers = currentPersona?.mcpServers || [];

  return (
    <div className={styles.editorContainer}>
      <div className={styles.header}>
        {mode !== 'list' && (
          <button onClick={handleBackToList} className={styles.backButton} title="Back to persona list">
            <ArrowBack />
          </button>
        )}

        <h2 className={styles.title}>
          {mode === 'list' && 'Persona Management'}
          {mode === 'create' && 'Create New Persona'}
          {mode === 'edit' && `Edit Persona: ${selectedPersona?.name}`}
        </h2>

        {mode !== 'list' && (
          <button
            onClick={() => setShowPromptGenerator(!showPromptGenerator)}
            className={`${styles.generatorToggle} ${showPromptGenerator ? styles.active : ''}`}
            title="Toggle system prompt generator"
          >
            <AutoFixHigh />
            <span className={styles.toggleText}>Generate Prompt</span>
          </button>
        )}
      </div>

      {error && <div className={styles.errorBanner}>{error}</div>}

      <div className={styles.content}>
        {mode === 'list' && (
          <PersonaList
            personas={personas}
            connections={connections}
            onEdit={handleEdit}
            onDelete={onDeletePersona}
            onDuplicate={onDuplicatePersona}
            onCreateNew={handleCreateNew}
            isLoading={isLoading}
            error={error}
          />
        )}

        {(mode === 'create' || mode === 'edit') && (
          <div className={styles.editorContent}>
            <div
              className={`${styles.formSection} ${showPromptGenerator ? styles.formWithGenerator : styles.formFull}`}
            >
              <PersonaForm
                persona={currentPersona}
                connections={connections}
                availableToolHandlers={availableToolHandlers}
                onSave={handleSave}
                onCancel={handleCancel}
                onGeneratePrompt={onGeneratePrompt}
                onPromptReceived={onPromptReceived}
                generatedPrompt={generatedPrompt}
                isLoading={isLoading}
              />
            </div>

            {showPromptGenerator && (
              <div className={styles.generatorSection}>
                <SystemPromptGenerator
                  connections={connections}
                  selectedMcpServers={selectedMcpServers}
                  onPromptGenerated={handlePromptGenerated}
                  isLoading={isLoading}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default PersonaEditor;
