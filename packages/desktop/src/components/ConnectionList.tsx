import CheckCircle from '@mui/icons-material/CheckCircle';
import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import Error from '@mui/icons-material/Error';
import PlayArrow from '@mui/icons-material/PlayArrow';
import PushPin from '@mui/icons-material/PushPin';
import PushPinOutlined from '@mui/icons-material/PushPinOutlined';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import Star from '@mui/icons-material/Star';
import StarBorder from '@mui/icons-material/StarBorder';
import { ConnectionConfig, ConnectionStatus, isAgentProvider, isConnectionActive, isLLMProvider, isTextConnection } from '@syndatis-agent/core/types/connection';
import React, { useState, useEffect } from 'react';

import { agentName } from '../lib/agent-labels';
import type { NativeDefault } from '../lib/api';

import AgentConnectionStatus from './AgentConnectionStatus';
import styles from './ConnectionList.module.css';

export interface ConnectionListProps {
  connections: ConnectionConfig[];
  onEdit: (connection: ConnectionConfig) => void;
  onDelete: (connectionId: string) => Promise<void>;
  onDuplicate: (connectionId: string) => Promise<void>;
  onTest?: (connection: ConnectionConfig) => Promise<{ success: boolean; error?: string; response?: string }>;
  onCreateNew: () => void;
  isLoading?: boolean;
  error?: string | null;
  /** Id of the connection currently starred as the server default (or null). */
  defaultConnectionId?: string | null;
  /** Star/unstar a connection as the server default. */
  onSetDefault?: (id: string | null) => void | Promise<void>;
  /** Activate or deactivate a connection without deleting it. */
  onSetActive?: (id: string, active: boolean) => void | Promise<void>;
  /** The default native connection: chosen, used, and why (null: unknown). */
  nativeDefault?: NativeDefault | null;
  /** Choose a text connection as the native default, or clear the choice. */
  onSetNativeDefault?: (id: string | null) => void | Promise<void>;
}

/**
 * One line saying what workflows, personas and one-shot requests run on. When
 * nothing usable is chosen it names the fallback, which is how an
 * out-of-credit connection came to answer every title (2026-11-16).
 */
export function nativeDefaultLine(nativeDefault: NativeDefault, connections: ConnectionConfig[]): string {
  const name = (id: string | null) => (id ? connections.find((c) => c.id === id)?.name ?? id : '');
  const used = name(nativeDefault.effectiveId);
  const chosen = nativeDefault.id;
  const prefix = 'Workflows, personas, titles and progress updates run on';
  if (nativeDefault.source === 'native') return `${prefix} “${used}”, the default native connection.`;
  const ignored = chosen ? `“${name(chosen)}” is chosen as the native default but cannot be used (deactivated or missing). ` : '';
  switch (nativeDefault.source) {
    case 'starred':
      return `${ignored}${prefix} “${used}”, the starred connection. Pin one to choose another.`;
    case 'environment':
      return `${ignored}${prefix} “${used}”, from DEFAULT_CONNECTION_ID in the server's environment. Pin one to choose another.`;
    case 'first-active':
      return `${ignored}${prefix} “${used}” only because it is the first active text connection. Pin one to choose.`;
    default:
      return `${ignored}No active text connection: workflows, personas, titles and progress updates cannot run.`;
  }
}

interface ConnectionWithStatus extends ConnectionConfig {
  status: ConnectionStatus;
  testResult?: { success: boolean; error?: string; response?: string };
}

const ConnectionList: React.FC<ConnectionListProps> = ({
  connections,
  onEdit,
  onDelete,
  onDuplicate,
  onTest,
  onCreateNew,
  isLoading = false,
  error = null,
  defaultConnectionId = null,
  onSetDefault,
  onSetActive,
  nativeDefault = null,
  onSetNativeDefault,
}) => {
  const [connectionsWithStatus, setConnectionsWithStatus] = useState<ConnectionWithStatus[]>([]);
  const [testingConnections, setTestingConnections] = useState<Set<string>>(new Set());
  const [deletingConnections, setDeletingConnections] = useState<Set<string>>(new Set());
  const [duplicatingConnections, setDuplicatingConnections] = useState<Set<string>>(new Set());

  useEffect(() => {
    const filtered = connections
      .map((conn) => ({ ...conn, status: ConnectionStatus.INACTIVE as ConnectionStatus }))
      .filter((v) => isLLMProvider(v.provider));
    setConnectionsWithStatus(filtered);
  }, [connections]);

  const handleTestConnection = async (connection: ConnectionConfig) => {
    if (!onTest || testingConnections.has(connection.id)) return;

    setTestingConnections((prev) => new Set(prev).add(connection.id));

    try {
      const result = await onTest(connection);
      setConnectionsWithStatus((prev) =>
        prev.map((conn) => (conn.id === connection.id ? { ...conn, testResult: result } : conn)),
      );
    } catch {
      setConnectionsWithStatus((prev) =>
        prev.map((conn) =>
          conn.id === connection.id
            ? { ...conn, testResult: { success: false, error: 'Test failed' } }
            : conn,
        ),
      );
    } finally {
      setTestingConnections((prev) => {
        const newSet = new Set(prev);
        newSet.delete(connection.id);
        return newSet;
      });
    }
  };

  const handleDeleteConnection = async (connectionId: string) => {
    if (deletingConnections.has(connectionId)) return;

    const connection = connections.find((c) => c.id === connectionId);
    if (!connection) return;

    const confirmDelete = window.confirm(
      `Are you sure you want to delete "${connection.name}"? This action cannot be undone.`,
    );
    if (!confirmDelete) return;

    setDeletingConnections((prev) => new Set(prev).add(connectionId));
    try {
      await onDelete(connectionId);
    } catch (err) {
      console.error('Failed to delete connection:', err);
      alert('Failed to delete connection. Please try again.');
    } finally {
      setDeletingConnections((prev) => {
        const newSet = new Set(prev);
        newSet.delete(connectionId);
        return newSet;
      });
    }
  };

  const handleDuplicateConnection = async (connectionId: string) => {
    if (duplicatingConnections.has(connectionId)) return;

    setDuplicatingConnections((prev) => new Set(prev).add(connectionId));
    try {
      await onDuplicate(connectionId);
    } catch (err) {
      console.error('Failed to duplicate connection:', err);
      alert('Failed to duplicate connection. Please try again.');
    } finally {
      setDuplicatingConnections((prev) => {
        const newSet = new Set(prev);
        newSet.delete(connectionId);
        return newSet;
      });
    }
  };

  const getStatusIcon = (connection: ConnectionWithStatus) => {
    if (connection.testResult) {
      return connection.testResult.success ? (
        <CheckCircle className={styles.statusIconSuccess} />
      ) : (
        <Error className={styles.statusIconError} />
      );
    }

    switch (connection.status) {
      case ConnectionStatus.ACTIVE:
        return <CheckCircle className={styles.statusIconActive} />;
      case ConnectionStatus.CONNECTING:
        return <PlayArrow className={styles.statusIconConnecting} />;
      case ConnectionStatus.ERROR:
        return <Error className={styles.statusIconError} />;
      default:
        return <RadioButtonUnchecked className={styles.statusIconInactive} />;
    }
  };

  const getProviderColor = (provider: string) => {
    switch (provider.toLowerCase()) {
      case 'claude-code':
      case 'codex':
        return styles.providerAgent;
      case 'openai':
        return styles.providerOpenAI;
      case 'anthropic':
        return styles.providerAnthropic;
      case 'lmstudio':
        return styles.providerLMStudio;
      case 'ollama':
        return styles.providerOllama;
      default:
        return styles.providerDefault;
    }
  };

  if (isLoading) {
    return (
      <div className={styles.container}>
        <div className={styles.loading}>Loading connections...</div>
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
        <h2 className={styles.title}>Connections</h2>
        <button onClick={onCreateNew} className={styles.createButton} disabled={isLoading}>
          + New Connection
        </button>
      </div>
      {nativeDefault && (
        <div
          className={`${styles.nativeDefaultLine} ${nativeDefault.source === 'native' ? '' : styles.nativeDefaultFallback}`}
          data-testid="native-default-line"
        >
          {nativeDefaultLine(nativeDefault, connections)}
        </div>
      )}

      {connectionsWithStatus.length === 0 ? (
        <div className={styles.emptyState}>
          <div className={styles.emptyStateIcon}>🔌</div>
          <h3 className={styles.emptyStateTitle}>No connections yet</h3>
          <p className={styles.emptyStateDescription}>
            Create your first connection to get started with AI providers.
          </p>
          <button onClick={onCreateNew} className={styles.emptyStateButton}>
            Create Connection
          </button>
        </div>
      ) : (
        <div className={styles.connectionList}>
          {connectionsWithStatus.map((connection) => (
            <div
              key={connection.id}
              className={`${styles.connectionCard} ${isConnectionActive(connection) ? '' : styles.connectionInactive}`}
              data-testid="connection-card"
            >
              <div className={styles.connectionHeader}>
                <div className={styles.connectionInfo}>
                  {getStatusIcon(connection)}
                  <div className={styles.connectionDetails}>
                    <h3 className={styles.connectionName}>
                      {connection.name}
                      {!isConnectionActive(connection) && <span className={styles.inactiveBadge}>Inactive</span>}
                    </h3>
                    <div className={styles.connectionMeta}>
                      <span
                        className={`${styles.providerBadge} ${getProviderColor(connection.provider)}`}
                      >
                        {isAgentProvider(connection.provider) ? agentName(connection.provider) : connection.provider}
                      </span>
                      {(connection.model || isAgentProvider(connection.provider)) && (
                        <span className={styles.modelInfo}>
                          {isAgentProvider(connection.provider)
                            ? [connection.model ?? 'CLI default model', connection.reasoningEffort].filter(Boolean).join(' · ')
                            : connection.model}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className={styles.connectionActions}>
                  {onSetActive && (
                    <button
                      onClick={() => onSetActive(connection.id, !isConnectionActive(connection))}
                      className={styles.actionButton}
                      title={
                        isConnectionActive(connection)
                          ? 'Deactivate: nothing new runs on it and pickers leave it out; its settings and chats stay'
                          : 'Activate it again'
                      }
                      aria-pressed={isConnectionActive(connection)}
                    >
                      {isConnectionActive(connection) ? 'Deactivate' : 'Activate'}
                    </button>
                  )}
                  {onSetDefault && (
                    <button
                      onClick={() =>
                        onSetDefault(defaultConnectionId === connection.id ? null : connection.id)
                      }
                      className={`${styles.actionButton} ${
                        defaultConnectionId === connection.id ? styles.starActive : ''
                      }`}
                      title={
                        isAgentProvider(connection.provider)
                          ? defaultConnectionId === connection.id
                            ? `Default for new chats: they run the ${agentName(connection.provider)} CLI. Titles and progress updates use the default native connection (pin). Click to unset.`
                            : `Set as the default for new chats, which then run the ${agentName(connection.provider)} CLI`
                          : defaultConnectionId === connection.id
                            ? 'Default for new chats (also used for titles & progress updates when no native default is pinned). Click to unset.'
                            : 'Set as the default for new chats'
                      }
                      aria-pressed={defaultConnectionId === connection.id}
                    >
                      {defaultConnectionId === connection.id ? (
                        <Star fontSize="small" />
                      ) : (
                        <StarBorder fontSize="small" />
                      )}
                    </button>
                  )}
                  {/* nativeDefault is null until a server that knows it answers */}
                  {onSetNativeDefault && nativeDefault && isTextConnection(connection) && (
                    <button
                      onClick={() =>
                        onSetNativeDefault(nativeDefault?.id === connection.id ? null : connection.id)
                      }
                      className={`${styles.actionButton} ${
                        nativeDefault?.id === connection.id ? styles.pinActive : ''
                      }`}
                      title={
                        nativeDefault?.id === connection.id
                          ? 'Default native connection: workflows, personas, titles and progress updates run on it. Click to unset.'
                          : 'Set as the default native connection, for workflows, personas, titles and progress updates'
                      }
                      aria-label="Default native connection"
                      aria-pressed={nativeDefault?.id === connection.id}
                      data-testid="native-default-toggle"
                    >
                      {nativeDefault?.id === connection.id ? (
                        <PushPin fontSize="small" />
                      ) : (
                        <PushPinOutlined fontSize="small" />
                      )}
                    </button>
                  )}
                  {onTest && (
                    <button
                      onClick={() => handleTestConnection(connection)}
                      disabled={testingConnections.has(connection.id)}
                      className={styles.actionButton}
                      title="Test connection"
                    >
                      {testingConnections.has(connection.id) ? '...' : 'Test'}
                    </button>
                  )}
                  <button
                    onClick={() => onEdit(connection)}
                    className={styles.actionButton}
                    title="Edit connection"
                  >
                    <Edit fontSize="small" />
                  </button>
                  <button
                    onClick={() => handleDuplicateConnection(connection.id)}
                    disabled={duplicatingConnections.has(connection.id)}
                    className={styles.actionButton}
                    title="Duplicate connection"
                  >
                    {duplicatingConnections.has(connection.id) ? '...' : <ContentCopy fontSize="small" />}
                  </button>
                  <button
                    onClick={() => handleDeleteConnection(connection.id)}
                    disabled={deletingConnections.has(connection.id)}
                    className={`${styles.actionButton} ${styles.deleteButton}`}
                    title="Delete connection"
                  >
                    {deletingConnections.has(connection.id) ? '...' : <Delete fontSize="small" />}
                  </button>
                </div>
              </div>

              {connection.testResult && (
                <div
                  className={`${styles.testResult} ${connection.testResult.success ? styles.testSuccess : styles.testError}`}
                >
                  {isAgentProvider(connection.provider)
                    ? `${connection.testResult.success ? '✓' : '✗'} ${connection.testResult.response ?? connection.testResult.error ?? ''}`
                    : connection.testResult.success
                    ? `✓ Model replied${
                        connection.testResult.response ? `: “${connection.testResult.response}”` : ''
                      }`
                    : `✗ ${connection.testResult.error}`}
                </div>
              )}

              {isAgentProvider(connection.provider) && (
                <AgentConnectionStatus connectionId={connection.id} provider={connection.provider} />
              )}

              <div className={styles.connectionFooter}>
                <div className={styles.connectionUrl}>
                  {isAgentProvider(connection.provider) ? (
                    <span title="Where its chats work, and what they may change. Set on the connection.">
                      {connection.metadata?.directory || 'Project default directory'}
                      {' · '}
                      {connection.metadata?.access === 'read-only' ? 'read-only' : 'may change files'}
                    </span>
                  ) : connection.baseUrl ? (
                    <span title={connection.baseUrl}>
                      {connection.baseUrl.length > 50
                        ? `${connection.baseUrl.substring(0, 47)}...`
                        : connection.baseUrl}
                    </span>
                  ) : (
                    <span className={styles.noUrl}>No URL configured</span>
                  )}
                </div>
                <div className={styles.connectionId} title={connection.id}>
                  ID:{' '}
                  {connection.id.length > 20 ? `${connection.id.substring(0, 17)}...` : connection.id}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default ConnectionList;
