import Add from '@mui/icons-material/Add';
import React from 'react';

import ActionButton from './ActionButton';
import own from './EntityList.module.css';

/**
 * A list's own CSS module. It provides the shared chrome's classes:
 * container, header, title, createButton, loading, error, emptyState,
 * emptyStateIcon, emptyStateTitle, emptyStateDescription, emptyStateButton.
 */
export type EntityListStyles = Readonly<Record<string, string>>;

export interface EntityListProps {
  styles: EntityListStyles;
  title: string;
  /** "+ New Connection" */
  createLabel: string;
  onCreateNew: () => void;
  /** Shown instead of the list until the first load answers. */
  loading?: boolean;
  loadingLabel: string;
  /** A failed load or action: a banner over the list, which stays usable. */
  error?: string | null;
  onDismissError?: () => void;
  empty: boolean;
  emptyState: { icon: React.ReactNode; title: string; description: string; buttonLabel: string };
  /** Between the header and the list (the native-default line). */
  notice?: React.ReactNode;
  children: React.ReactNode;
}

/** The header, error banner, loading line and empty state the registry lists share. */
const EntityList: React.FC<EntityListProps> = ({
  styles,
  title,
  createLabel,
  onCreateNew,
  loading = false,
  loadingLabel,
  error = null,
  onDismissError,
  empty,
  emptyState,
  notice,
  children,
}) => (
  <div className={styles.container}>
    <div className={styles.header}>
      <h2 className={styles.title}>{title}</h2>
      <ActionButton plain icon={<Add fontSize="small" />} label={createLabel} onClick={onCreateNew} className={styles.createButton} />
    </div>
    {notice}
    {error && (
      <div className={`${styles.error} ${own.banner}`} role="alert">
        <span className={own.bannerText}>{error}</span>
        {onDismissError && (
          <button type="button" className={own.dismiss} onClick={onDismissError} aria-label="Dismiss" title="Dismiss">
            ×
          </button>
        )}
      </div>
    )}
    {loading ? (
      <div className={styles.loading}>{loadingLabel}</div>
    ) : empty ? (
      <div className={styles.emptyState}>
        <div className={styles.emptyStateIcon}>{emptyState.icon}</div>
        <h3 className={styles.emptyStateTitle}>{emptyState.title}</h3>
        <p className={styles.emptyStateDescription}>{emptyState.description}</p>
        <button onClick={onCreateNew} className={styles.emptyStateButton}>
          {emptyState.buttonLabel}
        </button>
      </div>
    ) : (
      children
    )}
  </div>
);

export default EntityList;
