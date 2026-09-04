import ContentCopy from '@mui/icons-material/ContentCopy';
import Delete from '@mui/icons-material/Delete';
import Edit from '@mui/icons-material/Edit';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import React, { useState } from 'react';

import type { McpServerConfig } from '../lib/api';

import styles from './MCPServerList.module.css';

export interface MCPServerListProps {
  servers: McpServerConfig[];
  onEdit: (server: McpServerConfig) => void;
  onDelete: (serverName: string) => Promise<void>;
  onDuplicate: (serverName: string) => Promise<void>;
  onTest?: (server: McpServerConfig) => Promise<{ success: boolean; error?: string }>;
  onCreateNew: () => void;
  isLoading?: boolean;
  error?: string | null;
}

interface McpServerWithStatus extends McpServerConfig {
  testResult?: { success: boolean; error?: string };
}

const MCPServerList: React.FC<MCPServerListProps> = ({
  servers,
  onEdit,
  onDelete,
  onDuplicate,
  onTest,
  onCreateNew,
  isLoading = false,
  error = null,
}) => {
  const [serversWithStatus, setServersWithStatus] = useState<McpServerWithStatus[]>([]);
  const [testingServers, setTestingServers] = useState<Set<string>>(new Set());
  const [deletingServers, setDeletingServers] = useState<Set<string>>(new Set());
  const [duplicatingServers, setDuplicatingServers] = useState<Set<string>>(new Set());

  React.useEffect(() => {
    setServersWithStatus(servers.map((server) => ({ ...server })));
  }, [servers]);

  const handleTestServer = async (server: McpServerConfig) => {
    if (!onTest || testingServers.has(server.name)) return;
    setTestingServers((prev) => new Set(prev).add(server.name));
    try {
      const result = await onTest(server);
      setServersWithStatus((prev) =>
        prev.map((srv) => (srv.name === server.name ? { ...srv, testResult: result } : srv)),
      );
    } catch {
      setServersWithStatus((prev) =>
        prev.map((srv) =>
          srv.name === server.name
            ? { ...srv, testResult: { success: false, error: 'Test failed' } }
            : srv,
        ),
      );
    } finally {
      setTestingServers((prev) => {
        const newSet = new Set(prev);
        newSet.delete(server.name);
        return newSet;
      });
    }
  };

  const handleDeleteServer = async (serverName: string) => {
    if (deletingServers.has(serverName)) return;
    const server = servers.find((s) => s.name === serverName);
    if (!server) return;

    const confirmDelete = window.confirm(
      `Are you sure you want to delete MCP server "${server.name}"? This action cannot be undone.`,
    );
    if (!confirmDelete) return;

    setDeletingServers((prev) => new Set(prev).add(serverName));
    try {
      await onDelete(serverName);
    } catch (err) {
      console.error('Failed to delete MCP server:', err);
      alert('Failed to delete MCP server. Please try again.');
    } finally {
      setDeletingServers((prev) => {
        const newSet = new Set(prev);
        newSet.delete(serverName);
        return newSet;
      });
    }
  };

  const handleDuplicateServer = async (serverName: string) => {
    if (duplicatingServers.has(serverName)) return;
    setDuplicatingServers((prev) => new Set(prev).add(serverName));
    try {
      await onDuplicate(serverName);
    } catch (err) {
      console.error('Failed to duplicate MCP server:', err);
      alert('Failed to duplicate MCP server. Please try again.');
    } finally {
      setDuplicatingServers((prev) => {
        const newSet = new Set(prev);
        newSet.delete(serverName);
        return newSet;
      });
    }
  };

  const getStatusIcon = (server: McpServerWithStatus) => {
    if (server.testResult) {
      return server.testResult.success ? (
        <div className={styles.statusIconSuccess} title="Test successful">
          ✓
        </div>
      ) : (
        <div className={styles.statusIconError} title={`Test failed: ${server.testResult.error}`}>
          ✗
        </div>
      );
    }
    return <RadioButtonUnchecked className={styles.statusIconInactive} />;
  };

  const getServerTypeBadge = (server: McpServerConfig) =>
    server.type ? styles.serverTypeStdio : styles.serverTypeDefault;

  const formatCommand = (command: string, args?: string[]) =>
    !args || args.length === 0 ? command : `${command} ${args.join(' ')}`;

  const truncateText = (text: string, maxLength: number) =>
    text.length <= maxLength ? text : `${text.substring(0, maxLength - 3)}...`;

  if (isLoading) {
    return (
      <div className={styles.container}>
        <div className={styles.loading}>Loading MCP servers...</div>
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
        <h2 className={styles.title}>MCP Servers</h2>
        <button onClick={onCreateNew} className={styles.createButton} disabled={isLoading}>
          + New MCP Server
        </button>
      </div>

      {serversWithStatus.length === 0 ? (
        <div className={styles.emptyState}>
          <div className={styles.emptyStateIcon}>🔧</div>
          <h3 className={styles.emptyStateTitle}>No MCP servers yet</h3>
          <p className={styles.emptyStateDescription}>
            Create your first MCP server to extend AI capabilities with custom tools.
          </p>
          <button onClick={onCreateNew} className={styles.emptyStateButton}>
            Create MCP Server
          </button>
        </div>
      ) : (
        <div className={styles.serverList}>
          {serversWithStatus.map((server) => (
            <div key={server.name} className={styles.serverCard}>
              <div className={styles.serverHeader}>
                <div className={styles.serverInfo}>
                  {getStatusIcon(server)}
                  <div className={styles.serverDetails}>
                    <h3 className={styles.serverName}>{server.name}</h3>
                    <div className={styles.serverMeta}>
                      {server.type && (
                        <span
                          className={`${styles.typeBadge} ${getServerTypeBadge(server)}`}
                        >
                          {server.type}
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
                    <button
                      onClick={() => handleTestServer(server)}
                      disabled={testingServers.has(server.name)}
                      className={styles.actionButton}
                      title="Test server connectivity"
                    >
                      {testingServers.has(server.name) ? '...' : 'Test'}
                    </button>
                  )}
                  <button
                    onClick={() => onEdit(server)}
                    className={styles.actionButton}
                    title="Edit server"
                  >
                    <Edit fontSize="small" />
                  </button>
                  <button
                    onClick={() => handleDuplicateServer(server.name)}
                    disabled={duplicatingServers.has(server.name)}
                    className={styles.actionButton}
                    title="Duplicate server"
                  >
                    {duplicatingServers.has(server.name) ? (
                      '...'
                    ) : (
                      <ContentCopy fontSize="small" />
                    )}
                  </button>
                  <button
                    onClick={() => handleDeleteServer(server.name)}
                    disabled={deletingServers.has(server.name)}
                    className={`${styles.actionButton} ${styles.deleteButton}`}
                    title="Delete server"
                  >
                    {deletingServers.has(server.name) ? '...' : <Delete fontSize="small" />}
                  </button>
                </div>
              </div>

              {server.testResult && (
                <div
                  className={`${styles.testResult} ${server.testResult.success ? styles.testSuccess : styles.testError}`}
                >
                  {server.testResult.success
                    ? '✓ Server test successful'
                    : `✗ ${server.testResult.error}`}
                </div>
              )}

              <div className={styles.serverFooter}>
                <div className={styles.serverCommand}>
                  <span title={formatCommand(server.command, server.args)}>
                    {truncateText(formatCommand(server.command, server.args), 60)}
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
          ))}
        </div>
      )}
    </div>
  );
};

export default MCPServerList;
