import React from 'react';

import panel from './DiskSpacePanel.module.css';
import ModalBackdrop from './ModalBackdrop';

/** A dialog over the app, or the body of a screen of its own whose header and back button the phone draws. */
export type PanelVariant = 'dialog' | 'screen';

export interface PanelFrameProps {
  title: string;
  variant?: PanelVariant;
  /** A request is in flight: the dialog cannot be dismissed. */
  busy: boolean;
  onClose: () => void;
  className?: string;
  /** The buttons at the foot; the dialog adds Close to them. */
  actions?: React.ReactNode;
  children: React.ReactNode;
}

/** The frame the server's panels share (disk space, mesh, updates). */
const PanelFrame: React.FC<PanelFrameProps> = ({ title, variant = 'dialog', busy, onClose, className = '', actions, children }) => {
  const id = React.useId();
  if (variant === 'screen') {
    return <section className={`${panel.panel} ${className} ${panel.screen}`} aria-label={title}>
      {children}
      {actions && <div className={panel.actions}>{actions}</div>}
    </section>;
  }
  return <ModalBackdrop onDismiss={onClose} disabled={busy}>
    <div className={`${panel.panel} ${className}`} role="dialog" aria-modal="true" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
      <div className={panel.actions}>
        {actions}
        <button type="button" disabled={busy} onClick={onClose}>Close</button>
      </div>
    </div>
  </ModalBackdrop>;
};

export default PanelFrame;
