import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import NetworkCheck from '@mui/icons-material/NetworkCheck';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import React, { useState } from 'react';

import { useBusyIds } from '../hooks/useBusyIds';
import type { McpServerConfig } from '../lib/api';
import { TRANSPORT_LABEL, describeTarget, transportOf } from '../lib/mcp-config';

import ActionButton from './ActionButton';
import EntityList from './EntityList';
import styles from './MCPServerList.module.css';

export interface MCPServerListProps {
  servers: McpServerConfig[];
  onEdit: (server: McpServerConfig) => void;
  onDelete: (serverName: string) => Promise<void>;
  onDuplicate: (serverName: string) => Promise<void>;
  onTest?: (server: McpServerConfig) => Promise<{ success: boolean; error?: string }>;
  onCreateNew: () => void;
  isLoading?: boolean;
  /** A failed load or action, shown over the list. */
  error?: string | null;
  onDismissError?: () => void;
}

type TestResult = { success: boolean; error?: string };

const MCPServerList: React.FC<MCPServerListProps> = ({
  servers,
  onEdit,
  onDelete,
  onDuplicate,
  onTest,
  onCreateNew,
  isLoading = false,
  error = null,
  onDismissError,
}) => {
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const testing = useBusyIds();
  const deleting = useBusyIds();
  const duplicating = useBusyIds();

  const handleTestServer = (server: McpServerConfig) => {
    if (!onTest) return;
    void testing.run(server.name, async () => {
      const result = await onTest(server).catch((): TestResult => ({ success: false, error: 'Test failed' }));
      setTestResults((prev) => ({ ...prev, [server.name]: result }));
    });
  };

  const handleDeleteServer = (server: McpServerConfig) => {
    if (deleting.has(server.name)) return;
    if (!window.confirm(`Are you sure you want to delete MCP server "${server.name}"? This action cannot be undone.`)) return;
    void deleting.run(server.name, () => onDelete(server.name));
  };

  const getStatusIcon = (result: TestResult | undefined) => {
    if (result) {
      return result.success ? (
        <div className={styles.statusIconSuccess} title="Test successful">
          ✓
        </div>
      ) : (
        <div className={styles.statusIconError} title={`Test failed: ${result.error}`}>
          ✗
        </div>
      );
    }
    return <RadioButtonUnchecked className={styles.statusIconInactive} />;
  };

  const getServerTypeBadge = (server: McpServerConfig) =>
    transportOf(server) === 'stdio' ? styles.serverTypeStdio : styles.serverTypeDefault;

  const truncateText = (text: string, maxLength: number) =>
    text.length <= maxLength ? text : `${text.substring(0, maxLength - 3)}...`;

  return (
    <EntityList
      styles={styles}
      title="MCP Servers"
      createLabel="+ New MCP Server"
      onCreateNew={onCreateNew}
      loading={isLoading}
      loadingLabel="Loading MCP servers..."
      error={error}
      onDismissError={onDismissError}
      empty={servers.length === 0}
      emptyState={{
        icon: '🔧',
        title: 'No MCP servers yet',
        description: 'Create your first MCP server to extend AI capabilities with custom tools.',
        buttonLabel: 'Create MCP Server',
      }}
    >
        <div className={styles.serverList}>
          {servers.map((server) => {
            const testResult = testResults[server.name];
            return (
            <div key={server.name} className={styles.serverCard}>
              <div className={styles.serverHeader}>
                <div className={styles.serverInfo}>
                  {getStatusIcon(testResult)}
                  <div className={styles.serverDetails}>
                    <h3 className={styles.serverName}>{server.name}</h3>
                    <div className={styles.serverMeta}>
                      {server.type && (
                        <span
                          className={`${styles.typeBadge} ${getServerTypeBadge(server)}`}
                        >
                          {TRANSPORT_LABEL[transportOf(server)]}
                        </span>
                      )}
                      {server.capabilities && Object.keys(server.capabilities).length > 0 && (
                        <span className={styles.capabilitiesInfo}>
                          {Object.keys(server.capabilities).length} capabilities
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className={styles.serverActions}>
                  {onTest && (
                    <ActionButton
                      plain
                      icon={<NetworkCheck fontSize="small" />}
                      label={testing.has(server.name) ? '...' : 'Test'}
                      onClick={() => handleTestServer(server)}
                      disabled={testing.has(server.name)}
                      className={styles.actionButton}
                      tip="Test server connectivity"
                    />
                  )}
                  <button
                    onClick={() => onEdit(server)}
                    className={styles.actionButton}
                    title="Edit server"
                  >
                    <Edit fontSize="small" />
                  </button>
                  <button
                    onClick={() => void duplicating.run(server.name, () => onDuplicate(server.name))}
                    disabled={duplicating.has(server.name)}
                    className={styles.actionButton}
                    title="Duplicate server"
                  >
                    {duplicating.has(server.name) ? (
                      '...'
                    ) : (
                      <ContentCopy fontSize="small" />
                    )}
                  </button>
                  <button
                    onClick={() => handleDeleteServer(server)}
                    disabled={deleting.has(server.name)}
                    className={`${styles.actionButton} ${styles.deleteButton}`}
                    title="Delete server"
                  >
                    {deleting.has(server.name) ? '...' : <Delete fontSize="small" />}
                  </button>
                </div>
              </div>

              {testResult && (
                <div
                  className={`${styles.testResult} ${testResult.success ? styles.testSuccess : styles.testError}`}
                >
                  {testResult.success
                    ? '✓ Server test successful'
                    : `✗ ${testResult.error}`}
                </div>
              )}

              <div className={styles.serverFooter}>
                <div className={styles.serverCommand}>
                  <span title={describeTarget(server)}>
                    {truncateText(describeTarget(server), 60)}
                  </span>
                </div>
                <div className={styles.serverMetadata}>
                  {server.env && Object.keys(server.env).length > 0 && (
                    <span
                      className={styles.envInfo}
                      title={`${Object.keys(server.env).length} environment variables`}
                    >
                      {Object.keys(server.env).length} env vars
                    </span>
                  )}
                  {typeof server.metadata?.description === 'string' && (
                    <span
                      className={styles.descriptionInfo}
                      title={server.metadata.description}
                    >
                      {truncateText(server.metadata.description, 30)}
                    </span>
                  )}
                </div>
              </div>
            </div>
            );
          })}
        </div>
    </EntityList>
  );
};

export default MCPServerList;
