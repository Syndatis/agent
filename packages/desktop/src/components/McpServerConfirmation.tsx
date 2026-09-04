import React from 'react';

import styles from './McpServerConfirmation.module.css';

interface McpServerConfirmationProps {
  selectedServers: string[];
  onConfirm: () => void;
  onCancel: () => void;
}

const McpServerConfirmation: React.FC<McpServerConfirmationProps> = ({
  selectedServers,
  onConfirm,
  onCancel,
}) => {
  return (
    <div className={styles.overlay}>
      <div className={styles.modal}>
        <h3 className={styles.title}>Confirm MCP Servers</h3>
        <p className={styles.message}>
          The prompt generator will use tools from the currently selected MCP servers:
        </p>

        <div className={styles.serverList}>
          {selectedServers.length > 0 ? (
            <ul className={styles.serverList}>
              {selectedServers.map((server) => (
                <li key={server} className={styles.serverItem}>
                  <span className={styles.serverName}>{server}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.noServers}>No MCP servers selected</p>
          )}
        </div>

        <p className={styles.warning}>
          {selectedServers.length === 0
            ? 'Are you sure you want to continue without MCP server tools?'
            : 'Is this correct?'}
        </p>

        <div className={styles.buttonGroup}>
          <button
            type="button"
            onClick={onCancel}
            className={`${styles.button} ${styles.cancelButton}`}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`${styles.button} ${styles.confirmButton}`}
          >
            {selectedServers.length === 0 ? 'Continue Anyway' : 'Yes, Proceed'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default McpServerConfirmation;
