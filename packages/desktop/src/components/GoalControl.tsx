import type { ChatGoal, GoalState } from '@syndatis-agent/session-view';
import React, { useEffect, useState } from 'react';

import { setSessionGoal } from '../lib/api';

import styles from './GoalControl.module.css';

interface Props {
  sessionId: string;
  goal: ChatGoal | null;
  /** The goal as the server now has it (the stream also reports it). */
  onChange: (goal: ChatGoal | null) => void;
}

const LABELS: Record<GoalState, string> = { on: 'on', paused: 'paused', aborted: 'aborted', realized: 'realized' };

/** The goal pill in a top-level chat's header, and the panel that sets it. */
export default function GoalControl({ sessionId, goal, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(goal?.text ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (!open) setText(goal?.text ?? ''); }, [goal?.text, open]);

  const change = async (state: GoalState | 'off', withText?: string) => {
    setSaving(true);
    setError('');
    try {
      const next = await setSessionGoal(sessionId, { state, ...(withText !== undefined ? { text: withText } : {}) });
      onChange(next);
      if (state === 'off') setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const held = goal?.state === 'on' && !!goal.stoppedAt;
  const label = !goal ? 'Set goal' : held ? 'Goal · on hold' : `Goal · ${LABELS[goal.state]}`;
  const edited = text.trim() !== (goal?.text ?? '');

  return (
    <>
      <button
        type="button"
        className={styles.pill}
        data-state={goal ? (held ? 'held' : goal.state) : 'none'}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        title={goal ? `${goal.text}${goal.outcome ? `\n\n${goal.outcome}` : ''}` : 'Give this chat a goal it keeps working toward'}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="8" cy="8" r="0.8" fill="currentColor" />
        </svg>
        {label}
      </button>
      {open && (
        <section className={styles.panel} aria-label="Goal">
          <div className={styles.head}>
            <strong>Goal</strong>
            {goal && <span className={styles.state} data-state={held ? 'held' : goal.state}>{held ? 'on hold' : LABELS[goal.state]}</span>}
            <button type="button" className={styles.close} onClick={() => setOpen(false)} aria-label="Close the goal panel">×</button>
          </div>
          <textarea
            aria-label="Goal text"
            rows={3}
            maxLength={4000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="What this chat should achieve, and how you will know it has…"
          />
          {goal?.outcome && <p className={styles.outcome}>{goal.outcome}</p>}
          {held && <p className={styles.outcome}>The chat was stopped; reminders resume after its next turn.</p>}
          <div className={styles.actions}>
            {!goal && <button type="button" className={styles.primary} disabled={saving || !text.trim()} onClick={() => void change('on', text)}>Start</button>}
            {goal?.state === 'on' && (
              <>
                {edited && <button type="button" className={styles.primary} disabled={saving || !text.trim()} onClick={() => void change('on', text)}>Save</button>}
                <button type="button" disabled={saving} onClick={() => void change('paused')}>Pause</button>
                <button type="button" disabled={saving} onClick={() => void change('realized')}>Mark realized</button>
                <button type="button" disabled={saving} onClick={() => void change('aborted')}>Abort</button>
              </>
            )}
            {goal && goal.state !== 'on' && (
              <button type="button" className={styles.primary} disabled={saving || !text.trim()} onClick={() => void change('on', edited ? text : undefined)}>
                {goal.state === 'paused' ? 'Resume' : 'Turn back on'}
              </button>
            )}
            {goal?.state === 'paused' && <button type="button" disabled={saving} onClick={() => void change('aborted')}>Abort</button>}
            {goal && <button type="button" disabled={saving} onClick={() => void change('off')}>Clear</button>}
          </div>
          {error && <p role="alert" className={styles.error}>{error}</p>}
          <p className={styles.hint}>
            While the goal is on, the chat is reminded of it whenever it stops, and makes its own decisions rather than asking you. It ends the goal with goal_met, or goal_unreachable for a hard blocker.
          </p>
        </section>
      )}
    </>
  );
}
