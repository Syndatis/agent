import React, { useEffect, useState } from 'react';

import { login, setApiKey } from '../lib/api';

import styles from './ApiKeyManager.module.css';

interface ApiKeyManagerProps {
  onApiKeyReady?: (apiKey: string) => void;
}

/**
 * API Key Manager (ported from electron-app).
 *
 * Behavior change vs Electron:
 * The old electron-app stored/generated API keys on the local machine via
 * `window.electronAPI.getOrCreateApiKey()` / `generateApiKey()` /
 * `storeApiKey()`. In the Tauri desktop build we don't have those helpers
 * because the sidecar manages its own keys on startup and the desktop
 * process simply reads them via the `get_server_url` / auth flow.
 *
 * Consequently this component now exposes a reduced surface:
 *   - Enter/paste an API key
 *   - Test it via `POST /api/sessions`
 *   - Remember it in-process (via `setApiKey`)
 *   - Persist it to localStorage under `syndatis.apiKey` for UX convenience
 *
 * Removed: "Get or Create", "Generate New", "Delete Stored" — these were
 * backed by electron-side key-store APIs that don't exist on the server.
 * We keep the same component name so Phase 3d / legacy callers still wire
 * to it as `onApiKeyReady(key)`.
 */
export const ApiKeyManager: React.FC<ApiKeyManagerProps> = ({ onApiKeyReady }) => {
  const [apiKey, setApiKeyState] = useState<string>('');
  const [storedApiKey, setStoredApiKey] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [success, setSuccess] = useState<string>('');

  useEffect(() => {
    try {
      const stored = (typeof localStorage !== 'undefined' && localStorage.getItem('syndatis.apiKey')) || '';
      if (stored) {
        setStoredApiKey(stored);
        setApiKeyState(stored);
        setApiKey(stored);
        onApiKeyReady?.(stored);
      }
    } catch (err) {
      console.error('Failed to load stored API key:', err);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStoreApiKey = () => {
    if (!apiKey.trim()) {
      setError('Please enter an API key');
      return;
    }

    setLoading(true);
    setError('');
    setSuccess('');
    try {
      setApiKey(apiKey.trim());
      localStorage.setItem('syndatis.apiKey', apiKey.trim());
      setStoredApiKey(apiKey.trim());
      setSuccess('API key stored successfully!');
      onApiKeyReady?.(apiKey.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to store API key');
    } finally {
      setLoading(false);
    }
  };

  const handleTestApiKey = async () => {
    if (!apiKey.trim()) {
      setError('Please enter an API key to test');
      return;
    }

    setLoading(true);
    setError('');
    setSuccess('');

    try {
      await login(apiKey.trim());
      setSuccess('API key is valid and working!');
      onApiKeyReady?.(apiKey.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to test API key');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteApiKey = () => {
    setLoading(true);
    setError('');
    setSuccess('');

    try {
      localStorage.removeItem('syndatis.apiKey');
      setApiKeyState('');
      setStoredApiKey('');
      setApiKey('');
      setSuccess('Stored API key deleted successfully!');
      onApiKeyReady?.('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete API key');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={styles.apiKeyManager}>
      <h3>Server API Key Management</h3>

      {error && (
        <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
          {error}
        </div>
      )}

      {success && (
        <div className={`${styles.alert} ${styles.alertSuccess}`} role="alert">
          {success}
        </div>
      )}

      <div className={styles.formGroup}>
        <label htmlFor="apiKeyInput">API Key:</label>
        <textarea
          id="apiKeyInput"
          className={styles.formControl}
          rows={3}
          value={apiKey}
          onChange={(e) => setApiKeyState(e.target.value)}
          placeholder="Enter your server API key (64-character hex string)"
          disabled={loading}
        />
      </div>

      <div className={`${styles.buttonGroup} ${loading ? styles.loading : ''}`}>
        <button
          className={`${styles.btn} ${styles.btnInfo}`}
          onClick={handleStoreApiKey}
          disabled={loading}
        >
          {loading ? 'Processing...' : 'Store API Key'}
        </button>

        <button
          className={`${styles.btn} ${styles.btnWarning}`}
          onClick={handleTestApiKey}
          disabled={loading}
        >
          {loading ? 'Processing...' : 'Test API Key'}
        </button>

        {storedApiKey && (
          <button
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={handleDeleteApiKey}
            disabled={loading}
          >
            {loading ? 'Processing...' : 'Delete Stored Key'}
          </button>
        )}
      </div>

      {storedApiKey && (
        <div className={styles.storedKeyInfo}>
          <p className={styles.storedKeyText}>
            Stored API Key: {storedApiKey.substring(0, 8)}...{storedApiKey.substring(Math.max(56, storedApiKey.length - 8))}
          </p>
        </div>
      )}
    </div>
  );
};

export default ApiKeyManager;
