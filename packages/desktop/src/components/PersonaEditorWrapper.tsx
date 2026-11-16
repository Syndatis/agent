/**
 * The persona editor with its data: personas and connections loaded here,
 * saves and deletions applied and announced (`personasUpdated`), and the
 * system-prompt generator it can open. Mounted by the desktop's modal and the
 * phone's Manage screen alike.
 */
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig } from '@syndatis-agent/core/types';
import React, { lazy, useCallback, useEffect, useState } from 'react';

import { deletePersona, duplicatePersona, getConnections, getPersonas, savePersona, updatePersona } from '../lib/api';

const PersonaEditor = lazy(() => import('./PersonaEditor'));
const SystemPromptGenerator = lazy(() => import('./SystemPromptGenerator'));

export interface PersonaEditorWrapperProps {
  onClose: () => void;
  onPromptReceived?: (prompt: string) => void;
}

const PersonaEditorWrapper: React.FC<PersonaEditorWrapperProps> = ({ onClose, onPromptReceived }) => {
  const [personas, setPersonas] = useState<PersonaConfig[]>([]);
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPromptGenerator, setShowPromptGenerator] = useState(false);
  const [selectedMcpServersForGeneration, setSelectedMcpServersForGeneration] = useState<string[]>(
    [],
  );
  const [generatedPrompt, setGeneratedPrompt] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [personaList, connectionList] = await Promise.all([getPersonas(), getConnections()]);
      setPersonas(personaList);
      setConnections(connectionList);
    } catch (err) {
      console.error('Error loading data:', err);
      setError('Failed to load personas and connections');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const generatePersonaId = (name: string): string => {
    if (!name || name.trim() === '') {
      throw new Error('Persona name is required for ID generation');
    }
    const baseId = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const hash = Math.random().toString(36).substring(2, 8);
    return `${baseId}-${hash}`;
  };

  const handleSavePersona = async (persona: PersonaConfig) => {
    const personaToSave: PersonaConfig = { ...persona };
    if (!personaToSave.id) {
      personaToSave.id = generatePersonaId(persona.name || 'persona');
    }

    if (personas.find((p) => p.id === personaToSave.id)) {
      await updatePersona(personaToSave.id, personaToSave);
    } else {
      await savePersona(personaToSave);
    }

    await loadData();
    setGeneratedPrompt(null);
    window.dispatchEvent(new CustomEvent('personasUpdated'));
  };

  const handleDeletePersona = async (personaId: string) => {
    await deletePersona(personaId);
    await loadData();
    window.dispatchEvent(new CustomEvent('personasUpdated'));
  };

  const handleDuplicatePersona = async (personaId: string) => {
    await duplicatePersona(personaId);
    await loadData();
    window.dispatchEvent(new CustomEvent('personasUpdated'));
  };

  const handleGeneratePrompt = (mcpServers: string[]) => {
    setSelectedMcpServersForGeneration(mcpServers);
    setShowPromptGenerator(true);
  };

  const handlePromptGenerated = (prompt: string) => {
    setGeneratedPrompt(prompt);
    setShowPromptGenerator(false);
  };

  return (
    <>
      <PersonaEditor
        personas={personas}
        connections={connections}
        onSavePersona={handleSavePersona}
        onDeletePersona={handleDeletePersona}
        onDuplicatePersona={handleDuplicatePersona}
        onClose={onClose}
        isLoading={isLoading}
        error={error}
        onGeneratePrompt={handleGeneratePrompt}
        onPromptReceived={onPromptReceived}
        generatedPrompt={generatedPrompt}
      />

      {showPromptGenerator && (
        <div className="modal-backdrop" onClick={() => setShowPromptGenerator(false)}>
          <div className="prompt-generator-modal" onClick={(e) => e.stopPropagation()}>
            <SystemPromptGenerator
              connections={connections}
              selectedMcpServers={selectedMcpServersForGeneration}
              onPromptGenerated={(prompt) => {
                handlePromptGenerated(prompt);
              }}
              isLoading={isLoading}
            />
            <button
              className="editor-close-button"
              onClick={() => setShowPromptGenerator(false)}
              title="Close"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export default PersonaEditorWrapper;
