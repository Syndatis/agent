import React from 'react';

import { useEntityEditor, type EditorMode } from '../hooks/useEntityEditor';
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
  /** 'list', or 'create' to open on a new item's form. */
  initialMode?: Exclude<EditorMode, 'edit'>;
  /** Told whether the open form holds unsaved edits, so whatever closes the editor can ask first. */
  onDirtyChange?: (dirty: boolean) => void;
}

const MCPServerEditor: React.FC<MCPServerEditorProps> = ({
  onClose,
  initialMode = 'list',
  onDirtyChange,
}) => {
  // An edit goes to the name the server was opened under, so a rename moves
  // it rather than adding a second server, and a new server whose name is
  // taken is refused by the server instead of merged over the existing one.
  const editor = useEntityEditor<McpServerConfig>({
    noun: 'MCP server',
    load: getMcpServers,
    create: saveMcpServer,
    update: updateMcpServer,
    remove: deleteMcpServer,
    duplicate: duplicateMcpServer,
    keyOf: (s) => s.name,
    initialMode,
  });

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
    if (!editor.cancel()) onClose?.();
  };

  return (
    <div className={styles.container}>
      {editor.mode === 'list' ? (
        <MCPServerList
          servers={editor.items}
          onEdit={editor.startEdit}
          onDelete={editor.remove}
          onDuplicate={editor.duplicate}
          onTest={handleTestServer}
          onCreateNew={editor.startCreate}
          isLoading={editor.loading && editor.items.length === 0}
          error={editor.error}
          onDismissError={() => editor.setError(null)}
        />
      ) : (
        <MCPServerForm
          server={editor.current}
          onSave={editor.save}
          onCancel={handleCancel}
          onTest={handleTestServer}
          isLoading={editor.saving}
          onDirtyChange={onDirtyChange}
        />
      )}
    </div>
  );
};

export default MCPServerEditor;
