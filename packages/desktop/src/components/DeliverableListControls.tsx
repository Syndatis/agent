import React from 'react';

import { DELIVERABLE_SORTS, isDeliverableSort, type DeliverableSort } from '../lib/deliverable-sort';

import styles from './DeliverableListControls.module.css';

interface Props {
  sort: DeliverableSort;
  onSortChange: (sort: DeliverableSort) => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** Rows the filter lets through, and rows there are. */
  shown: number;
  total: number;
  className?: string;
}

/**
 * The filter field and sort menu above a list of deliverables; says "N of M"
 * while the filter hides some. Escape clears the filter.
 */
export default function DeliverableListControls({ sort, onSortChange, query, onQueryChange, shown, total, className }: Props) {
  return (
    <div className={`${styles.controls} ${className ?? ''}`}>
      <input
        type="search"
        className={styles.filter}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.stopPropagation(); onQueryChange(''); } }}
        placeholder="Filter by name"
        aria-label="Filter deliverables"
      />
      <select
        className={styles.sort}
        value={sort}
        onChange={(e) => { if (isDeliverableSort(e.target.value)) onSortChange(e.target.value); }}
        aria-label="Sort deliverables"
      >
        {DELIVERABLE_SORTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
      </select>
      {query.trim() && shown < total && <span className={styles.count} aria-live="polite">{shown} of {total}</span>}
    </div>
  );
}
