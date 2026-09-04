import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import Person from '@mui/icons-material/Person';
import Settings from '@mui/icons-material/Settings';
import { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React, { useState } from 'react';

import styles from './PersonaList.module.css';

export interface PersonaListProps {
  personas: PersonaConfig[];
  connections: ConnectionConfig[];
  onEdit: (persona: PersonaConfig) => void;
  onDelete: (personaId: string) => Promise<void>;
  onDuplicate: (personaId: string) => Promise<void>;
  onCreateNew: () => void;
  isLoading?: boolean;
  error?: string | null;
}

const PersonaList: React.FC<PersonaListProps> = ({
  personas,
  connections,
  onEdit,
  onDelete,
  onDuplicate,
  onCreateNew,
  isLoading = false,
  error = null,
}) => {
  const [deletingPersonas, setDeletingPersonas] = useState<Set<string>>(new Set());
  const [duplicatingPersonas, setDuplicatingPersonas] = useState<Set<string>>(new Set());

  const handleDeletePersona = async (personaId: string) => {
    const persona = personas.find((p) => p.id === personaId);
    if (!persona) return;

    const confirmDelete = window.confirm(
      `Are you sure you want to delete "${persona.name}"? This action cannot be undone.`,
    );
    if (!confirmDelete) return;

    setDeletingPersonas((prev) => new Set(prev).add(personaId));
    try {
      await onDelete(personaId);
    } catch (err) {
      console.error('Failed to delete persona:', err);
      alert('Failed to delete persona. Please try again.');
    } finally {
      setDeletingPersonas((prev) => {
        const newSet = new Set(prev);
        newSet.delete(personaId);
        return newSet;
      });
    }
  };

  const handleDuplicatePersona = async (personaId: string) => {
    if (duplicatingPersonas.has(personaId)) return;

    setDuplicatingPersonas((prev) => new Set(prev).add(personaId));
    try {
      await onDuplicate(personaId);
    } catch (err) {
      console.error('Failed to duplicate persona:', err);
      alert('Failed to duplicate persona. Please try again.');
    } finally {
      setDuplicatingPersonas((prev) => {
        const newSet = new Set(prev);
        newSet.delete(personaId);
        return newSet;
      });
    }
  };

  const getConnectionInfo = (persona: PersonaConfig) => {
    if (persona.connectionId) {
      return connections.find((conn) => conn.id === persona.connectionId);
    }
    return null;
  };

  // A persona is "tool-enabled" if it brings ANY tools — MCP servers, native
  // plugins, or attached workflow tools — not just MCP servers.
  const hasTools = (persona: PersonaConfig) =>
    (persona.mcpServers?.length ?? 0) > 0 ||
    (persona.nativePlugins?.length ?? 0) > 0 ||
    (persona.workflows?.length ?? 0) > 0;

  const getPersonaType = (persona: PersonaConfig) =>
    hasTools(persona) ? 'Tool-Enabled' : 'Standard';

  const getPersonaTypeColor = (persona: PersonaConfig) =>
    hasTools(persona) ? styles.personaTypeTool : styles.personaTypeStandard;

  if (isLoading) {
    return (
      <div className={styles.container}>
        <div className={styles.loading}>Loading personas...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.container}>
        <div className={styles.error}>{error}</div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <h2 className={styles.title}>Personas</h2>
        <button onClick={onCreateNew} className={styles.createButton} disabled={isLoading}>
          + New Persona
        </button>
      </div>

      {personas.length === 0 ? (
        <div className={styles.emptyState}>
          <div className={styles.emptyStateIcon}>
            <Person style={{ fontSize: 48 }} />
          </div>
          <h3 className={styles.emptyStateTitle}>No personas yet</h3>
          <p className={styles.emptyStateDescription}>
            Create your first persona to get started with AI assistants.
          </p>
          <button onClick={onCreateNew} className={styles.emptyStateButton}>
            Create Persona
          </button>
        </div>
      ) : (
        <div className={styles.personaList}>
          {personas
            .filter((persona) => persona && persona.id)
            .map((persona) => {
              const connection = getConnectionInfo(persona);
              const personaType = getPersonaType(persona);

              return (
                <div key={persona.id} className={styles.personaCard}>
                  <div className={styles.personaHeader}>
                    <div className={styles.personaInfo}>
                      <div className={styles.personaMainInfo}>
                        <h3 className={styles.personaName}>{persona.name || 'Unnamed Persona'}</h3>
                        <div className={styles.personaMeta}>
                          <span
                            className={`${styles.personaTypeBadge} ${getPersonaTypeColor(persona)}`}
                          >
                            {personaType}
                          </span>
                          {connection && (
                            <span className={styles.connectionBadge}>
                              {connection.name} ({connection.provider})
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className={styles.personaActions}>
                      <button
                        onClick={() => onEdit(persona)}
                        className={styles.actionButton}
                        title="Edit persona"
                      >
                        <Edit fontSize="small" />
                      </button>
                      <button
                        onClick={() => handleDuplicatePersona(persona.id)}
                        disabled={duplicatingPersonas.has(persona.id)}
                        className={styles.actionButton}
                        title="Duplicate persona"
                      >
                        {duplicatingPersonas.has(persona.id) ? (
                          '...'
                        ) : (
                          <ContentCopy fontSize="small" />
                        )}
                      </button>
                      <button
                        onClick={() => handleDeletePersona(persona.id)}
                        disabled={deletingPersonas.has(persona.id)}
                        className={`${styles.actionButton} ${styles.deleteButton}`}
                        title="Delete persona"
                      >
                        {deletingPersonas.has(persona.id) ? '...' : <Delete fontSize="small" />}
                      </button>
                    </div>
                  </div>

                  {persona.description && (
                    <div className={styles.personaDescription}>{persona.description}</div>
                  )}

                  <div className={styles.personaFooter}>
                    <div className={styles.personaDetails}>
                      {persona.mcpServers && persona.mcpServers.length > 0 && (
                        <div className={styles.mcpServers}>
                          <Settings fontSize="small" className={styles.settingsIcon} />
                          <span>
                            {persona.mcpServers.length} MCP server
                            {persona.mcpServers.length !== 1 ? 's' : ''}
                          </span>
                        </div>
                      )}

                      {persona.nativePlugins && persona.nativePlugins.length > 0 && (
                        <div className={styles.mcpServers}>
                          <Settings fontSize="small" className={styles.settingsIcon} />
                          <span>
                            {persona.nativePlugins.length} native plugin
                            {persona.nativePlugins.length !== 1 ? 's' : ''}
                          </span>
                        </div>
                      )}

                      {persona.workflows && persona.workflows.length > 0 && (
                        <div className={styles.mcpServers}>
                          <Settings fontSize="small" className={styles.settingsIcon} />
                          <span>
                            {persona.workflows.length} workflow tool
                            {persona.workflows.length !== 1 ? 's' : ''}
                          </span>
                        </div>
                      )}

                      {persona.systemPrompt && (
                        <div className={styles.promptInfo}>
                          Direct prompt ({persona.systemPrompt.length} chars)
                        </div>
                      )}

                      {persona.promptFile && (
                        <div className={styles.promptInfo}>Prompt file: {persona.promptFile}</div>
                      )}
                    </div>

                    <div className={styles.personaId} title={persona.id}>
                      ID:{' '}
                      {persona.id && persona.id.length > 20
                        ? `${persona.id.substring(0, 17)}...`
                        : persona.id || 'No ID'}
                    </div>
                  </div>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
};

export default PersonaList;
