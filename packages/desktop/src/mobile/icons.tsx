/** The phone's icons: 24 × 24 strokes in the current colour. */
import React from 'react';

const Icon: React.FC<{ d: string | string[]; fill?: boolean }> = ({ d, fill }) => (
  <svg viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke={fill ? 'none' : 'currentColor'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {(Array.isArray(d) ? d : [d]).map((p) => <path key={p} d={p} />)}
  </svg>
);

export const NowIcon = () => <Icon d="M3 12h4l3-8 4 16 3-8h4" />;
export const SessionsIcon = () => <Icon d={['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3.5 6h.01', 'M3.5 12h.01', 'M3.5 18h.01']} />;
export const AskIcon = () => <Icon d="M21 12a8 8 0 0 1-11.5 7.2L4 21l1.8-5.5A8 8 0 1 1 21 12z" />;
export const SettingsIcon = () => (
  <Icon d={['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z']} />
);
export const PlusIcon = () => <Icon d={['M12 5v14', 'M5 12h14']} />;
export const RefreshIcon = () => <Icon d={['M21 12a9 9 0 1 1-2.6-6.4', 'M21 4v5h-5']} />;
export const PauseIcon = () => <Icon d={['M9 5v14', 'M15 5v14']} />;
export const PlayIcon = () => <Icon d="M7 5l12 7-12 7z" fill />;
export const SparkIcon = () => <Icon d={['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'M6 6l2.5 2.5', 'M15.5 15.5L18 18', 'M18 6l-2.5 2.5', 'M8.5 15.5L6 18']} />;
export const BackIcon = () => <Icon d="M15 18l-6-6 6-6" />;
export const FolderIcon = () => <Icon d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />;
export const MapIcon = () => <Icon d={['M8 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10z', 'M18 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M15 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z']} />;
export const AttachIcon = () => <Icon d="M21 11.5l-8.5 8.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />;
