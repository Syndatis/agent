/** A tab's heading, under the instance's own title when the user gave it one. */
import React from 'react';

import { useAppearance } from '../lib/appearance';

import now from './now.module.css';

export const TabTitle: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { appearance } = useAppearance();
  return (
    <div className={now.barTitle}>
      {appearance.title !== appearance.defaultTitle && <span className={now.eyebrow}>{appearance.title}</span>}
      <h1>{children}</h1>
    </div>
  );
};
