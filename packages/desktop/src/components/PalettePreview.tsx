import type { PaletteSeeds } from '@syndatis-agent/api-client';
import { derivePalette } from '@syndatis-agent/core/lib/palette';
import React, { useMemo } from 'react';

import styles from './AppearancePanel.module.css';

/** The app in miniature, painted with a palette's own derived tokens. */
const PalettePreview: React.FC<{ seeds: PaletteSeeds }> = ({ seeds }) => {
  const style = useMemo(() => derivePalette(seeds).tokens as React.CSSProperties, [seeds]);
  return (
    <div className={styles.preview} style={style} aria-hidden="true">
      <div className={styles.previewRail}><i /><i /><i /></div>
      <div className={styles.previewPage}>
        <div className={styles.previewCard}>
          <b>Aa</b><span /><span />
          <div className={styles.previewDots}><i data-kind="ok" /><i data-kind="warn" /><i data-kind="err" /><i data-kind="info" /></div>
        </div>
        <em>Aa</em>
      </div>
    </div>
  );
};

export default PalettePreview;
