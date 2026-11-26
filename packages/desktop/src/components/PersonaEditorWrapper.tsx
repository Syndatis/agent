/**
 * The persona editor with its data: personas and connections loaded here,
 * saves and deletions applied and announced (`personasUpdated`), and the
 * system-prompt generator it can open. Mounted by the desktop's modal and the
 * phone's Manage screen alike.
 */
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig } from '@syndatis-agent/core/types';
import React, { Suspense, lazy, useState } from 'react';

import { useEntityEditor } from '../hooks/useEntityEditor';
import { deletePersona, duplicatePersona, getConnections, getPersonas, savePersona, updatePersona } from '../lib/api';

import ModalBackdrop from './ModalBackdrop';
import PersonaEditor from './PersonaEditor';

const SystemPromptGenerator = lazy(() => import('./SystemPromptGenerator'));

export interface PersonaEditorWrapperProps {
  onClose: () => void;
  /** Told whether the open form holds unsaved edits, so whatever closes the editor can ask first. */
  onDirtyChange?: (dirty: boolean) => void;
}

const announce = () => window.dispatchEvent(new CustomEvent('personasUpdated'));

const PersonaEditorWrapper: React.FC<PersonaEditorWrapperProps> = ({ onClose, onDirtyChange }) => {
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  /** The MCP servers the open generator describes; null while it is closed. */
  const [generatorServers, setGeneratorServers] = useState<string[] | null>(null);
  const [generatedPrompt, setGeneratedPrompt] = useState<string | null>(null);

  const editor = useEntityEditor<PersonaConfig>({
    noun: 'persona',
    load: async () => {
      const [personas, connectionList] = await Promise.all([getPersonas(), getConnections()]);
      setConnections(connectionList);
      return personas.filter((p) => p && p.id);
    },
    create: savePersona,
    update: updatePersona,
    remove: deletePersona,
    duplicate: duplicatePersona,
    keyOf: (p) => p.id,
    onChanged: announce,
  });

  // A generated prompt belongs to the form it was made for.
  const startCreate = () => {
    setGeneratedPrompt(null);
    editor.startCreate();
  };
  const startEdit = (persona: PersonaConfig) => {
    setGeneratedPrompt(null);
    editor.startEdit(persona);
  };
  const cancel = () => {
    setGeneratedPrompt(null);
    if (!editor.cancel()) onClose();
  };
  // A new persona goes without an id: the server makes one from its name.
  const save = async (persona: PersonaConfig) => {
    await editor.save(persona);
    setGeneratedPrompt(null);
  };

  return (
    <>
      <PersonaEditor
        mode={editor.mode}
        persona={editor.current}
        personas={editor.items}
        connections={connections}
        isLoading={editor.loading && editor.items.length === 0}
        isSaving={editor.saving}
        error={editor.error}
        onDismissError={() => editor.setError(null)}
        onCreateNew={startCreate}
        onEdit={startEdit}
        onCancel={cancel}
        onSave={save}
        onDelete={editor.remove}
        onDuplicate={editor.duplicate}
        onGeneratePrompt={setGeneratorServers}
        generatedPrompt={generatedPrompt}
        onDirtyChange={onDirtyChange}
      />

      {generatorServers && (
        <ModalBackdrop onDismiss={() => setGeneratorServers(null)}>
          <div className="prompt-generator-modal">
            <Suspense fallback={null}>
              <SystemPromptGenerator
                connections={connections}
                selectedMcpServers={generatorServers}
                onPromptGenerated={(prompt) => {
                  setGeneratedPrompt(prompt);
                  setGeneratorServers(null);
                }}
              />
            </Suspense>
            <button
              className="editor-close-button"
              onClick={() => setGeneratorServers(null)}
              title="Close"
              aria-label="Close"
            >
              ×
            </button>
          </div>
        </ModalBackdrop>
      )}
    </>
  );
};

export default PersonaEditorWrapper;
