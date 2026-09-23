import React, { useState, useEffect, useCallback } from 'react';

import {
  deleteMcpServer,
  duplicateMcpServer,
  getMcpServers,
  saveMcpServer,
  testMcpServer,
  updateMcpServer,
  type McpServerConfig,
} from '../lib/api';
import { describeTestSuccess } from '../lib/mcp-config';

import styles from './MCPServerEditor.module.css';
import MCPServerForm from './MCPServerForm';
import MCPServerList from './MCPServerList';

export interface MCPServerEditorProps {
  onClose?: () => void;
  initialMode?: 'list' | 'create' | 'edit';
  initialServer?: McpServerConfig | null;
  className?: string;
}

type EditorMode = 'list' | 'create' | 'edit';

interface MCPServerEditorState {
  mode: EditorMode;
  currentServer: McpServerConfig | null;
  servers: McpServerConfig[];
  isLoading: boolean;
  error: string | null;
}

const MCPServerEditor: React.FC<MCPServerEditorProps> = ({
  onClose,
  initialMode = 'list',
  initialServer = null,
  className = '',
}) => {
  const [state, setState] = useState<MCPServerEditorState>({
    mode: initialMode,
    currentServer: initialServer,
    servers: [],
    isLoading: false,
    error: null,
  });

  const loadServers = useCallback(async () => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      const servers = await getMcpServers();
      setState((prev) => ({ ...prev, servers: servers as McpServerConfig[], isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to load MCP servers',
        isLoading: false,
      }));
    }
  }, []);

  useEffect(() => {
    loadServers();
  }, [loadServers]);

  const handleCreateServer = () => {
    setState((prev) => ({ ...prev, mode: 'create', currentServer: null, error: null }));
  };

  const handleEditServer = (server: McpServerConfig) => {
    setState((prev) => ({ ...prev, mode: 'edit', currentServer: server, error: null }));
  };

  const handleSaveServer = async (config: McpServerConfig) => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      const existing = state.servers.find((s) => s.name === config.name);
      if (existing) {
        await updateMcpServer(config.name, config);
      } else {
        await saveMcpServer(config);
      }
      await loadServers();
      setState((prev) => ({ ...prev, mode: 'list', currentServer: null, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to save MCP server',
        isLoading: false,
      }));
    }
  };

  const handleDeleteServer = async (serverName: string) => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      await deleteMcpServer(serverName);
      await loadServers();
      setState((prev) => ({ ...prev, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to delete MCP server',
        isLoading: false,
      }));
    }
  };

  const handleDuplicateServer = async (serverName: string) => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      await duplicateMcpServer(serverName);
      await loadServers();
      setState((prev) => ({ ...prev, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to duplicate MCP server',
        isLoading: false,
      }));
    }
  };

  const handleTestServer = async (config: McpServerConfig) => {
    try {
      const res = await testMcpServer(config);
      return { success: res.ok, detail: describeTestSuccess(res) };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Test failed',
      };
    }
  };

  const handleCancel = () => {
    if (state.mode === 'list') {
      onClose?.();
    } else {
      setState((prev) => ({ ...prev, mode: 'list', currentServer: null, error: null }));
    }
  };

  const renderContent = () => {
    switch (state.mode) {
      case 'create':
      case 'edit':
        return (
          <MCPServerForm
            server={state.currentServer}
            onSave={handleSaveServer}
            onCancel={handleCancel}
            onTest={handleTestServer}
            isLoading={state.isLoading}
          />
        );
      case 'list':
      default:
        return (
          <MCPServerList
            servers={state.servers}
            onEdit={handleEditServer}
            onDelete={handleDeleteServer}
            onDuplicate={handleDuplicateServer}
            onTest={handleTestServer}
            onCreateNew={handleCreateServer}
            isLoading={state.isLoading}
            error={state.error}
          />
        );
    }
  };

  return <div className={`${styles.container} ${className}`}>{renderContent()}</div>;
};

export default MCPServerEditor;
