/**
 * The composer's microphone. Tap to dictate, tap again to finish. Interim
 * hypotheses are handed to the composer as they arrive, the accepted
 * transcript replaces them, and the button is simply absent when the device
 * has no recogniser.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { errorText } from '../lib/error-text';
import type { SpeechBackend, SpeechEvent } from '../lib/speech';

import styles from './mobile.module.css';

export type MicState = 'idle' | 'starting' | 'listening';

export interface MicButtonProps {
  backend: SpeechBackend;
  language?: string;
  /** Words as they are being recognised; replaced by `onResult`. */
  onInterim: (text: string) => void;
  /** The accepted transcript for one dictation. */
  onResult: (text: string) => void;
  onError?: (message: string) => void;
  disabled?: boolean;
}

export const MicButton: React.FC<MicButtonProps> = ({ backend, language, onInterim, onResult, onError, disabled }) => {
  const [state, setState] = useState<MicState>('idle');
  const [level, setLevel] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void backend.cancel();
    };
  }, [backend]);

  const handle = useCallback(
    (event: SpeechEvent) => {
      if (!mounted.current) return;
      switch (event.type) {
        case 'ready':
          setState('listening');
          break;
        case 'partial':
          onInterim(event.text);
          break;
        case 'result':
          onResult(event.text);
          break;
        case 'level':
          // dB around -2..10 → 0..1
          setLevel(Math.max(0, Math.min(1, (event.rms + 2) / 12)));
          break;
        case 'error':
          if (!event.retryable) onError?.(event.message);
          break;
        case 'end':
          setState('idle');
          setLevel(0);
          onInterim('');
          break;
      }
    },
    [onError, onInterim, onResult],
  );

  const toggle = useCallback(async () => {
    if (state === 'listening') {
      await backend.stop();
      return;
    }
    if (state === 'starting') return;
    setState('starting');
    try {
      await backend.start({ language }, handle);
      // A native engine reports `ready` itself; the web one does too. Until
      // then the button reads as starting, which is honest.
    } catch (err) {
      setState('idle');
      onError?.(errorText(err));
    }
  }, [backend, handle, language, onError, state]);

  const label = state === 'listening' ? 'Stop dictating' : state === 'starting' ? 'Starting microphone' : 'Dictate';
  return (
    <button
      type="button"
      className={styles.mic}
      data-state={state}
      onClick={() => void toggle()}
      disabled={disabled}
      aria-label={label}
      title={label}
      data-testid="mic-button"
    >
      {state === 'listening' ? '■' : '🎤'}
      {state === 'listening' && <span className={styles.micLevel} style={{ transform: `scaleX(${level})` }} />}
    </button>
  );
};

export default MicButton;
