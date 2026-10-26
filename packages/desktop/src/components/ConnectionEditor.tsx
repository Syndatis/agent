import { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React, { useState, useEffect, useCallback } from 'react';


import {
  deleteConnection,
  duplicateConnection,
  getConnections,
  getDefaultConnectionId,
  saveConnection,
  setConnectionActive,
  setDefaultConnectionId,
  testConnection,
  updateConnection,
} from '../lib/api';

import styles from './ConnectionEditor.module.css';
import ConnectionForm from './ConnectionForm';
import ConnectionList from './ConnectionList';

export interface ConnectionEditorProps {
  onClose?: () => void;
  initialMode?: 'list' | 'create' | 'edit';
  initialConnection?: ConnectionConfig | null;
  className?: string;
}

type EditorMode = 'list' | 'create' | 'edit';

interface ConnectionEditorState {
  mode: EditorMode;
  currentConnection: ConnectionConfig | null;
  connections: ConnectionConfig[];
  isLoading: boolean;
  error: string | null;
}

const ConnectionEditor: React.FC<ConnectionEditorProps> = ({
  onClose,
  initialMode = 'list',
  initialConnection = null,
  className = '',
}) => {
  const [state, setState] = useState<ConnectionEditorState>({
    mode: initialMode,
    currentConnection: initialConnection,
    connections: [],
    isLoading: false,
    error: null,
  });
  const [defaultId, setDefaultId] = useState<string | null>(null);

  const loadConnections = useCallback(async () => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      const [connections, def] = await Promise.all([getConnections(), getDefaultConnectionId()]);
      setDefaultId(def);
      setState((prev) => ({ ...prev, connections, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to load connections',
        isLoading: false,
      }));
    }
  }, []);

  useEffect(() => {
    loadConnections();
  }, [loadConnections]);

  const handleCreateConnection = () => {
    setState((prev) => ({ ...prev, mode: 'create', currentConnection: null, error: null }));
  };

  const handleEditConnection = (connection: ConnectionConfig) => {
    setState((prev) => ({ ...prev, mode: 'edit', currentConnection: connection, error: null }));
  };

  const handleSaveConnection = async (config: ConnectionConfig) => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      const existing = state.connections.find((c) => c.id === config.id);
      if (existing) {
        await updateConnection(config.id, config);
      } else {
        await saveConnection(config);
      }
      await loadConnections();
      setState((prev) => ({ ...prev, mode: 'list', currentConnection: null, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to save connection',
        isLoading: false,
      }));
    }
  };

  const handleDeleteConnection = async (connectionId: string) => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      await deleteConnection(connectionId);
      await loadConnections();
      setState((prev) => ({ ...prev, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to delete connection',
        isLoading: false,
      }));
    }
  };

  const handleDuplicateConnection = async (connectionId: string) => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      await duplicateConnection(connectionId);
      await loadConnections();
      setState((prev) => ({ ...prev, isLoading: false }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Failed to duplicate connection',
        isLoading: false,
      }));
    }
  };

  const handleSetActive = async (connectionId: string, active: boolean) => {
    setState((prev) => ({ ...prev, error: null }));
    try {
      await setConnectionActive(connectionId, active);
      await loadConnections();
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : `Failed to ${active ? 'activate' : 'deactivate'} the connection`,
      }));
    }
  };

  const handleTestConnection = async (config: ConnectionConfig) => {
    try {
      return await testConnection(config);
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
      setState((prev) => ({ ...prev, mode: 'list', currentConnection: null, error: null }));
    }
  };

  const handleSetDefault = useCallback(async (id: string | null) => {
    // Optimistic: reflect the star immediately, roll back on failure.
    const prev = defaultId;
    setDefaultId(id);
    try {
      const applied = await setDefaultConnectionId(id);
      setDefaultId(applied);
    } catch (err) {
      setDefaultId(prev);
      setState((s) => ({
        ...s,
        error: err instanceof Error ? err.message : 'Failed to set default connection',
      }));
    }
  }, [defaultId]);

  const renderContent = () => {
    switch (state.mode) {
      case 'create':
      case 'edit':
        return (
          <ConnectionForm
            connection={state.currentConnection}
            onSave={handleSaveConnection}
            onCancel={handleCancel}
            onTest={handleTestConnection}
            isLoading={state.isLoading}
          />
        );
      case 'list':
      default:
        return (
          <ConnectionList
            connections={state.connections}
            onEdit={handleEditConnection}
            onDelete={handleDeleteConnection}
            onDuplicate={handleDuplicateConnection}
            onTest={handleTestConnection}
            onCreateNew={handleCreateConnection}
            isLoading={state.isLoading}
            error={state.error}
            defaultConnectionId={defaultId}
            onSetDefault={handleSetDefault}
            onSetActive={handleSetActive}
          />
        );
    }
  };

  return <div className={`${styles.container} ${className}`}>{renderContent()}</div>;
};

export default ConnectionEditor;
