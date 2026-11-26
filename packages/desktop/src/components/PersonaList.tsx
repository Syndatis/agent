import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import Person from '@mui/icons-material/Person';
import Settings from '@mui/icons-material/Settings';
import { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React from 'react';

import { useBusyIds } from '../hooks/useBusyIds';

import EntityList from './EntityList';
import styles from './PersonaList.module.css';

export interface PersonaListProps {
  personas: PersonaConfig[];
  connections: ConnectionConfig[];
  onEdit: (persona: PersonaConfig) => void;
  onDelete: (personaId: string) => Promise<void>;
  onDuplicate: (personaId: string) => Promise<void>;
  onCreateNew: () => void;
  isLoading?: boolean;
  /** A failed load or action, shown over the list. */
  error?: string | null;
  onDismissError?: () => void;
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
  onDismissError,
}) => {
  const deleting = useBusyIds();
  const duplicating = useBusyIds();
  const shown = personas.filter((persona) => persona && persona.id);

  const handleDeletePersona = (persona: PersonaConfig) => {
    if (deleting.has(persona.id)) return;
    if (!window.confirm(`Are you sure you want to delete "${persona.name}"? This action cannot be undone.`)) return;
    void deleting.run(persona.id, () => onDelete(persona.id));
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

  return (
    <EntityList
      styles={styles}
      title="Personas"
      createLabel="+ New Persona"
      onCreateNew={onCreateNew}
      loading={isLoading}
      loadingLabel="Loading personas..."
      error={error}
      onDismissError={onDismissError}
      empty={shown.length === 0}
      emptyState={{
        icon: <Person style={{ fontSize: 48 }} />,
        title: 'No personas yet',
        description: 'Create your first persona to get started with AI assistants.',
        buttonLabel: 'Create Persona',
      }}
    >
        <div className={styles.personaList}>
          {shown.map((persona) => {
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
                        onClick={() => void duplicating.run(persona.id, () => onDuplicate(persona.id))}
                        disabled={duplicating.has(persona.id)}
                        className={styles.actionButton}
                        title="Duplicate persona"
                      >
                        {duplicating.has(persona.id) ? (
                          '...'
                        ) : (
                          <ContentCopy fontSize="small" />
                        )}
                      </button>
                      <button
                        onClick={() => handleDeletePersona(persona)}
                        disabled={deleting.has(persona.id)}
                        className={`${styles.actionButton} ${styles.deleteButton}`}
                        title="Delete persona"
                      >
                        {deleting.has(persona.id) ? '...' : <Delete fontSize="small" />}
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
    </EntityList>
  );
};

export default PersonaList;
