import MenuBook from '@mui/icons-material/MenuBook';
import React, { useEffect, useState } from 'react';

import { checkKnowledgeHealth, getKnowledgeHealth, type KnowledgeHealth } from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './KnowledgeAlert.module.css';
import PanelFrame from './PanelFrame';
import sidebar from './Sidebar.module.css';

const POLL_MS = 60_000;

/** The knowledge base's health, asked for now and every `POLL_MS` while the page is visible, and a setter for a check made by hand. */
export function useKnowledgeHealth(): [KnowledgeHealth | undefined, (health: KnowledgeHealth) => void] {
  const [health, setHealth] = useState<KnowledgeHealth>();
  useEffect(() => {
    let alive = true;
    // A server without the route, or one that is restarting, shows no alert.
    const load = async () => {
      try {
        const next = await getKnowledgeHealth();
        if (alive) setHealth(next);
      } catch { /* no alert */ }
    };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return [health, setHealth];
}

/** What to tell the user, or null while the base works, is switched off or was never installed. */
export function knowledgeAlert(health: KnowledgeHealth | undefined): string | null {
  if (health?.state === 'search-down') return 'Semantic search in the knowledge base is down';
  if (health?.state === 'engine-down') return 'The knowledge base does not start';
  return null;
}

const EFFECT: Partial<Record<KnowledgeHealth['state'], string>> = {
  'search-down': 'Agents can still read and write entries, but a question finds only entries that share its words.',
  'engine-down': 'Agents work without it: they can neither look anything up nor save what they learn.',
};

/** What is wrong, since when, what it costs, and a button that tries again. */
export function KnowledgeHealthDetails({ health, onChecked, buttonClass }: { health: KnowledgeHealth; onChecked: (health: KnowledgeHealth) => void; buttonClass?: string }) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const alert = knowledgeAlert(health);

  const check = async () => {
    setChecking(true);
    setError('');
    try {
      onChecked(await checkKnowledgeHealth());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setChecking(false);
    }
  };

  return <div className={styles.details}>
    {alert
      ? <>
        <p role="status">{alert}. {health.since && <>First seen {new Date(health.since).toLocaleString()}. </>}{EFFECT[health.state]}</p>
        {health.error && <pre className={styles.reason}>{health.error}</pre>}
        <p>The server tries again every few minutes. If it stays like this, restart the server: the engine (Grizabella 0.8.2 or later) repairs a damaged search index when it starts.</p>
      </>
      : <p role="status">{health.state === 'ok' ? 'The knowledge base works.' : 'The knowledge base is not in use.'}</p>}
    {error && <p role="alert" className={styles.failed}>{error}</p>}
    <button type="button" className={buttonClass ?? styles.check} disabled={checking} onClick={() => void check()}>{checking ? 'Checking…' : 'Check now'}</button>
  </div>;
}

/** Shown beside the notifications while the knowledge base fails; opens what is known about it. */
export default function KnowledgeAlert() {
  const [health, setHealth] = useKnowledgeHealth();
  const [open, setOpen] = useState(false);
  const label = knowledgeAlert(health);
  return <>
    {label && <div className={sidebar.commandSlot}>
      <button type="button" className={`${sidebar.commandButton} ${styles.down}`} title={label} aria-label={label} onClick={() => setOpen(true)}>
        <MenuBook fontSize="small" />
        <span>{label}</span>
      </button>
    </div>}
    {open && health && <PanelFrame title="Knowledge base" busy={false} onClose={() => setOpen(false)}>
      <KnowledgeHealthDetails health={health} onChecked={setHealth} />
    </PanelFrame>}
  </>;
}
