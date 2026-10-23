/** A bottom sheet: slides up over the screen; a tap outside or Escape closes it. */
import React, { useEffect } from 'react';

import styles from './now.module.css';

export const Sheet: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className={styles.sheetBackdrop} onClick={onClose} data-testid="sheet">
      <section className={styles.sheet} role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className={styles.handle} aria-hidden="true" />
        <div className={styles.sheetHead}>
          <h3>{title}</h3>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Close">×</button>
        </div>
        {children}
      </section>
    </div>
  );
};

export default Sheet;
