import React, { useEffect, useState } from 'react';

import { login, setApiKey } from '../lib/api';

import styles from './ApiKeyManager.module.css';

/**
 * The key this client signs in to the server with. A key is entered here,
 * tested with `POST /api/sessions`, and stored in localStorage under
 * `syndatis.apiKey`; keys themselves are issued by the server manager. The
 * stored key is never put back into the box, only named by its ends.
 */
export const ApiKeyManager: React.FC = () => {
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
        setApiKey(stored);
      }
    } catch (err) {
      console.error('Failed to load stored API key:', err);
    }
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
      setApiKeyState('');
      setSuccess('API key stored successfully!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to store API key');
    } finally {
      setLoading(false);
    }
  };

  const handleTestApiKey = async () => {
    // An empty box tests the stored key, which the box never shows.
    const key = apiKey.trim() || storedApiKey;
    if (!key) {
      setError('Please enter an API key to test');
      return;
    }

    setLoading(true);
    setError('');
    setSuccess('');

    try {
      await login(key);
      setSuccess('API key is valid and working!');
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
        <input
          id="apiKeyInput"
          type="password"
          className={styles.formControl}
          value={apiKey}
          onChange={(e) => setApiKeyState(e.target.value)}
          placeholder={storedApiKey ? 'Enter a new key to replace the stored one' : 'Enter your server API key (64-character hex string)'}
          autoComplete="off"
          spellCheck={false}
          disabled={loading}
        />
      </div>

      <div className={`${styles.buttonGroup} ${loading ? styles.loading : ''}`}>
        <button
          className={`${styles.btn} ${styles.btnPrimary}`}
          onClick={handleStoreApiKey}
          disabled={loading}
        >
          {loading ? 'Processing...' : 'Store API Key'}
        </button>

        <button
          className={`${styles.btn} ${styles.btnSecondary}`}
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
