import CheckCircle from '@mui/icons-material/CheckCircle';
import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import Error from '@mui/icons-material/Error';
import NetworkCheck from '@mui/icons-material/NetworkCheck';
import PowerSettingsNew from '@mui/icons-material/PowerSettingsNew';
import PushPin from '@mui/icons-material/PushPin';
import PushPinOutlined from '@mui/icons-material/PushPinOutlined';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import Star from '@mui/icons-material/Star';
import StarBorder from '@mui/icons-material/StarBorder';
import { ConnectionConfig, isAgentProvider, isConnectionActive, isLLMProvider, isTextConnection } from '@syndatis-agent/core/types/connection';
import React, { useState } from 'react';

import { useBusyIds } from '../hooks/useBusyIds';
import { agentDefaultLabel, agentName, agentRuns } from '../lib/agent-labels';
import type { NativeDefault } from '../lib/api';

import ActionButton from './ActionButton';
import AgentConnectionStatus from './AgentConnectionStatus';
import styles from './ConnectionList.module.css';
import EntityList from './EntityList';

export interface ConnectionListProps {
  connections: ConnectionConfig[];
  onEdit: (connection: ConnectionConfig) => void;
  onDelete: (connectionId: string) => Promise<void>;
  onDuplicate: (connectionId: string) => Promise<void>;
  onTest?: (connection: ConnectionConfig) => Promise<{ success: boolean; error?: string; response?: string }>;
  onCreateNew: () => void;
  isLoading?: boolean;
  /** A failed load or action, shown over the list. */
  error?: string | null;
  onDismissError?: () => void;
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
 * One line saying what workflows, personas and one-shot requests run on.
 * When nothing usable is chosen it names the fallback, so a connection that
 * is only used by default is not mistaken for a chosen one.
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

type TestResult = { success: boolean; error?: string; response?: string };

const ConnectionList: React.FC<ConnectionListProps> = ({
  connections,
  onEdit,
  onDelete,
  onDuplicate,
  onTest,
  onCreateNew,
  isLoading = false,
  error = null,
  onDismissError,
  defaultConnectionId = null,
  onSetDefault,
  onSetActive,
  nativeDefault = null,
  onSetNativeDefault,
}) => {
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const testing = useBusyIds();
  const deleting = useBusyIds();
  const duplicating = useBusyIds();
  const shown = connections.filter((c) => isLLMProvider(c.provider));

  const handleTestConnection = (connection: ConnectionConfig) => {
    if (!onTest) return;
    void testing.run(connection.id, async () => {
      const result = await onTest(connection).catch((): TestResult => ({ success: false, error: 'Test failed' }));
      setTestResults((prev) => ({ ...prev, [connection.id]: result }));
    });
  };

  const handleDeleteConnection = (connection: ConnectionConfig) => {
    if (deleting.has(connection.id)) return;
    if (!window.confirm(`Are you sure you want to delete "${connection.name}"? This action cannot be undone.`)) return;
    void deleting.run(connection.id, () => onDelete(connection.id));
  };

  const getStatusIcon = (result: TestResult | undefined) => {
    if (!result) return <RadioButtonUnchecked className={styles.statusIconInactive} />;
    return result.success ? (
      <CheckCircle className={styles.statusIconSuccess} />
    ) : (
      <Error className={styles.statusIconError} />
    );
  };

  const getProviderColor = (provider: string) => {
    if (isAgentProvider(provider)) return styles.providerAgent;
    switch (provider.toLowerCase()) {
      case 'openai':
        return styles.providerOpenAI;
      case 'anthropic':
        return styles.providerAnthropic;
      default:
        return styles.providerDefault;
    }
  };

  return (
    <EntityList
      styles={styles}
      title="Connections"
      createLabel="+ New Connection"
      onCreateNew={onCreateNew}
      loading={isLoading}
      loadingLabel="Loading connections..."
      error={error}
      onDismissError={onDismissError}
      empty={shown.length === 0}
      emptyState={{
        icon: '🔌',
        title: 'No connections yet',
        description: 'Create your first connection to get started with AI providers.',
        buttonLabel: 'Create Connection',
      }}
      notice={nativeDefault && (
        <div
          className={`${styles.nativeDefaultLine} ${nativeDefault.source === 'native' ? '' : styles.nativeDefaultFallback}`}
          data-testid="native-default-line"
        >
          {nativeDefaultLine(nativeDefault, connections)}
        </div>
      )}
    >
        <div className={styles.connectionList}>
          {shown.map((connection) => {
            const testResult = testResults[connection.id];
            return (
            <div
              key={connection.id}
              className={`${styles.connectionCard} ${isConnectionActive(connection) ? '' : styles.connectionInactive}`}
              data-testid="connection-card"
            >
              <div className={styles.connectionHeader}>
                <div className={styles.connectionInfo}>
                  {getStatusIcon(testResult)}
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
                            ? [connection.model ?? `${agentDefaultLabel(connection.provider)} model`, connection.reasoningEffort].filter(Boolean).join(' · ')
                            : connection.model}
                        </span>
                      )}
                      {connection.fallbackConnectionId && (
                        <span className={styles.modelInfo}>
                          Fallback: {connections.find((c) => c.id === connection.fallbackConnectionId)?.name ?? `${connection.fallbackConnectionId} (not found)`}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className={styles.connectionActions}>
                  {onSetActive && (
                    <ActionButton
                      plain
                      icon={<PowerSettingsNew fontSize="small" />}
                      label={isConnectionActive(connection) ? 'Deactivate' : 'Activate'}
                      onClick={() => onSetActive(connection.id, !isConnectionActive(connection))}
                      className={styles.actionButton}
                      tip={
                        isConnectionActive(connection)
                          ? 'Deactivate: nothing new runs on it and pickers leave it out; its settings and chats stay'
                          : 'Activate it again'
                      }
                      aria-pressed={isConnectionActive(connection)}
                    />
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
                            ? `Default for new chats: they run ${agentRuns(connection.provider)}. Titles and progress updates use the default native connection (pin). Click to unset.`
                            : `Set as the default for new chats, which then run ${agentRuns(connection.provider)}`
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
                    <ActionButton
                      plain
                      icon={<NetworkCheck fontSize="small" />}
                      label={testing.has(connection.id) ? '...' : 'Test'}
                      onClick={() => handleTestConnection(connection)}
                      disabled={testing.has(connection.id)}
                      className={styles.actionButton}
                      tip="Test connection"
                    />
                  )}
                  <button
                    onClick={() => onEdit(connection)}
                    className={styles.actionButton}
                    title="Edit connection"
                  >
                    <Edit fontSize="small" />
                  </button>
                  <button
                    onClick={() => void duplicating.run(connection.id, () => onDuplicate(connection.id))}
                    disabled={duplicating.has(connection.id)}
                    className={styles.actionButton}
                    title="Duplicate connection"
                  >
                    {duplicating.has(connection.id) ? '...' : <ContentCopy fontSize="small" />}
                  </button>
                  <button
                    onClick={() => handleDeleteConnection(connection)}
                    disabled={deleting.has(connection.id)}
                    className={`${styles.actionButton} ${styles.deleteButton}`}
                    title="Delete connection"
                  >
                    {deleting.has(connection.id) ? '...' : <Delete fontSize="small" />}
                  </button>
                </div>
              </div>

              {testResult && (
                <div
                  className={`${styles.testResult} ${testResult.success ? styles.testSuccess : styles.testError}`}
                >
                  {isAgentProvider(connection.provider)
                    ? `${testResult.success ? '✓' : '✗'} ${testResult.response ?? testResult.error ?? ''}`
                    : testResult.success
                    ? `✓ Model replied${testResult.response ? `: “${testResult.response}”` : ''}`
                    : `✗ ${testResult.error}`}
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
            );
          })}
        </div>
    </EntityList>
  );
};

export default ConnectionList;
