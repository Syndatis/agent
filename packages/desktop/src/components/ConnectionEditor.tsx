import { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React, { useState, useCallback } from 'react';

import { useEntityEditor, type EditorMode } from '../hooks/useEntityEditor';
import {
  deleteConnection,
  duplicateConnection,
  getConnections,
  getDefaultConnectionId,
  getDefaultNativeConnection,
  saveConnection,
  setConnectionActive,
  setDefaultConnectionId,
  setDefaultNativeConnectionId,
  type NativeDefault,
  testConnection,
  updateConnection,
} from '../lib/api';

import styles from './ConnectionEditor.module.css';
import ConnectionForm from './ConnectionForm';
import ConnectionList from './ConnectionList';

export interface ConnectionEditorProps {
  onClose?: () => void;
  /** 'list', or 'create' to open on a new item's form. */
  initialMode?: Exclude<EditorMode, 'edit'>;
  /** Told whether the open form holds unsaved edits, so whatever closes the editor can ask first. */
  onDirtyChange?: (dirty: boolean) => void;
}

const errorText = (err: unknown, fallback: string): string => (err instanceof Error ? err.message : fallback);

const ConnectionEditor: React.FC<ConnectionEditorProps> = ({
  onClose,
  initialMode = 'list',
  onDirtyChange,
}) => {
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [nativeDefault, setNativeDefault] = useState<NativeDefault | null>(null);

  const editor = useEntityEditor<ConnectionConfig>({
    noun: 'connection',
    load: async () => {
      const [connections, def, native] = await Promise.all([
        getConnections(),
        getDefaultConnectionId(),
        // A server without the route (older build) leaves the line out.
        getDefaultNativeConnection().catch(() => null),
      ]);
      setDefaultId(def);
      setNativeDefault(native);
      return connections;
    },
    create: saveConnection,
    update: updateConnection,
    remove: deleteConnection,
    duplicate: duplicateConnection,
    keyOf: (c) => c.id,
    initialMode,
  });
  const { setError } = editor;

  const refreshNativeDefault = useCallback(async () => {
    setNativeDefault(await getDefaultNativeConnection().catch(() => null));
  }, []);

  const handleSetActive = async (connectionId: string, active: boolean) => {
    await editor.act(
      () => setConnectionActive(connectionId, active),
      `Failed to ${active ? 'activate' : 'deactivate'} the connection`,
    );
  };

  const handleTestConnection = async (config: ConnectionConfig) => {
    try {
      return await testConnection(config);
    } catch (err) {
      return { success: false, error: errorText(err, 'Test failed') };
    }
  };

  const handleCancel = () => {
    if (!editor.cancel()) onClose?.();
  };

  const handleSetDefault = useCallback(async (id: string | null) => {
    // Optimistic: reflect the star immediately, roll back on failure.
    const prev = defaultId;
    setDefaultId(id);
    try {
      const applied = await setDefaultConnectionId(id);
      setDefaultId(applied);
      setError(null);
      // The star is the native default's fallback when it is a text connection.
      void refreshNativeDefault();
    } catch (err) {
      setDefaultId(prev);
      setError(errorText(err, 'Failed to set default connection'));
    }
  }, [defaultId, refreshNativeDefault, setError]);

  const handleSetNativeDefault = useCallback(async (id: string | null) => {
    try {
      setNativeDefault(await setDefaultNativeConnectionId(id));
      setError(null);
    } catch (err) {
      setError(errorText(err, 'Failed to set the default native connection'));
    }
  }, [setError]);

  return (
    <div className={styles.container}>
      {editor.mode === 'list' ? (
        <ConnectionList
          connections={editor.items}
          onEdit={editor.startEdit}
          onDelete={editor.remove}
          onDuplicate={editor.duplicate}
          onTest={handleTestConnection}
          onCreateNew={editor.startCreate}
          isLoading={editor.loading && editor.items.length === 0}
          error={editor.error}
          onDismissError={() => setError(null)}
          defaultConnectionId={defaultId}
          onSetDefault={handleSetDefault}
          nativeDefault={nativeDefault}
          onSetNativeDefault={handleSetNativeDefault}
          onSetActive={handleSetActive}
        />
      ) : (
        <ConnectionForm
          connection={editor.current}
          connections={editor.items}
          onSave={editor.save}
          onCancel={handleCancel}
          onTest={handleTestConnection}
          isLoading={editor.saving}
          onDirtyChange={onDirtyChange}
        />
      )}
    </div>
  );
};

export default ConnectionEditor;
