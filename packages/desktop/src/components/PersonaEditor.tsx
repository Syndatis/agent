import ArrowBack from '@mui/icons-material/ArrowBack';
import { getAvailableToolHandlers } from '@syndatis-agent/core/lib/tool-handler-names';
import { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React, { useState } from 'react';

import type { EditorMode } from '../hooks/useEntityEditor';

import styles from './PersonaEditor.module.css';
import PersonaForm from './PersonaForm';
import PersonaList from './PersonaList';

export interface PersonaEditorProps {
  mode: EditorMode;
  /** The persona open in the form; null when creating. */
  persona: PersonaConfig | null;
  personas: PersonaConfig[];
  connections: ConnectionConfig[];
  isLoading?: boolean;
  isSaving?: boolean;
  error?: string | null;
  onDismissError?: () => void;
  onCreateNew: () => void;
  onEdit: (persona: PersonaConfig) => void;
  /** Back to the list. */
  onCancel: () => void;
  /** Throws on failure, so the form shows why. */
  onSave: (config: PersonaConfig) => Promise<void>;
  onDelete: (personaId: string) => Promise<void>;
  onDuplicate: (personaId: string) => Promise<void>;
  /** Opens the system-prompt generator for these MCP servers. */
  onGeneratePrompt?: (mcpServers: string[]) => void;
  /** A prompt the generator made, merged into the open form. */
  generatedPrompt?: string | null;
  /** Told whether the open form holds unsaved edits. */
  onDirtyChange?: (dirty: boolean) => void;
}

/** The persona list and form, with the header that switches between them. */
const PersonaEditor: React.FC<PersonaEditorProps> = ({
  mode,
  persona,
  personas,
  connections,
  isLoading = false,
  isSaving = false,
  error = null,
  onDismissError,
  onCreateNew,
  onEdit,
  onCancel,
  onSave,
  onDelete,
  onDuplicate,
  onGeneratePrompt,
  generatedPrompt,
  onDirtyChange,
}) => {
  const [availableToolHandlers] = useState<string[]>(getAvailableToolHandlers);

  return (
    <div className={styles.editorContainer}>
      <div className={styles.header}>
        {mode !== 'list' && (
          <button onClick={onCancel} className={styles.backButton} title="Back to persona list">
            <ArrowBack />
          </button>
        )}

        <h2 className={styles.title}>
          {mode === 'list' && 'Persona Management'}
          {mode === 'create' && 'Create New Persona'}
          {mode === 'edit' && `Edit Persona: ${persona?.name}`}
        </h2>
      </div>

      <div className={styles.content}>
        {mode === 'list' ? (
          <PersonaList
            personas={personas}
            connections={connections}
            onEdit={onEdit}
            onDelete={onDelete}
            onDuplicate={onDuplicate}
            onCreateNew={onCreateNew}
            isLoading={isLoading}
            error={error}
            onDismissError={onDismissError}
          />
        ) : (
          <div className={styles.formSection}>
            <PersonaForm
              persona={mode === 'edit' ? persona : null}
              connections={connections}
              availableToolHandlers={availableToolHandlers}
              onSave={onSave}
              onCancel={onCancel}
              onGeneratePrompt={onGeneratePrompt}
              generatedPrompt={generatedPrompt}
              isLoading={isSaving}
              onDirtyChange={onDirtyChange}
            />
          </div>
        )}
      </div>
    </div>
  );
};

export default PersonaEditor;
