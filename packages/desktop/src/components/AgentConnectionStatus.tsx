/**
 * What an agent connection (Claude Code, Codex, Antigravity, Mistral Agents)
 * shows in the connections list: whether the agent is ready, its plan usage
 * and a way to sign in again, where the agent has them.
 * The status is read when the row mounts, on its own, so the list never
 * waits on a CLI.
 */
import { agentReportsUsage, agentSignsInHere, type AgentAuthStatus, type AgentLogin, type AgentUsage, type AgentUsageWindow } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { agentName } from '../lib/agent-labels';
import { cancelAgentLogin, getAgentLogin, getAgentStatus, startAgentLogin } from '../lib/api';
import { errorText } from '../lib/error-text';
import { externalLinkClick } from '../lib/open-external';

import styles from './ConnectionList.module.css';

const LOGIN_POLL_MS = 2000;
/** Polls that may fail in a row before the sign-in is given up on. */
const LOGIN_POLL_FAILURES = 3;

interface Props {
  connectionId: string;
  provider: string;
}

/** A reset time in the reader's own time zone: "Mon 16 Nov, 14:30". */
export function formatReset(resetsAt: string | undefined): string | undefined {
  if (!resetsAt) return undefined;
  const at = new Date(resetsAt);
  if (Number.isNaN(at.getTime())) return undefined;
  return at.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function severityOf(window: AgentUsageWindow): 'normal' | 'warning' | 'critical' {
  return window.severity ?? (window.percent >= 90 ? 'critical' : window.percent >= 70 ? 'warning' : 'normal');
}

function authLine(auth: AgentAuthStatus): string {
  // Mistral Agents runs in a Python helper and takes a key, not a sign-in.
  if (auth.provider === 'mistral-agents') {
    if (!auth.binary.found) return 'Mistral Agents helper not available';
    return auth.authenticated ? 'API key available' : 'No API key';
  }
  if (!auth.binary.found) return `${agentName(auth.provider)} CLI not found`;
  if (!auth.authenticated) return 'Not signed in';
  const account = auth.account ?? {};
  return ['Signed in', account.email, account.plan, !account.email && account.apiKeySource ? `API key (${account.apiKeySource})` : undefined]
    .filter(Boolean)
    .join(' · ');
}

function authDetail(auth: AgentAuthStatus): string | undefined {
  if (!auth.binary.found) return auth.binary.error ?? auth.error;
  if (!auth.authenticated) return auth.error ?? (auth.provider === 'antigravity' ? 'Sign in with agy in a terminal on the server.' : undefined);
  return undefined;
}

function authTitle(auth: AgentAuthStatus): string {
  const account = auth.account ?? {};
  const expires = formatReset(account.expiresAt);
  return [
    account.organization ? `Organization: ${account.organization}` : undefined,
    expires ? `Sign-in expires ${expires}` : undefined,
    auth.binary.version ? `CLI ${auth.binary.version}` : undefined,
    auth.binary.path,
    `Checked ${new Date(auth.checkedAt).toLocaleTimeString()}`,
  ].filter(Boolean).join('\n');
}

const UsageView: React.FC<{ usage: AgentUsage }> = ({ usage }) => {
  const credits = usage.credits
    ? usage.credits.unlimited ? 'Credits: unlimited' : usage.credits.balance !== undefined ? `Credits: ${usage.credits.balance}` : undefined
    : undefined;
  return (
    <div className={styles.agentUsage} data-testid="agent-usage">
      {(usage.plan || credits) && (
        <div className={styles.agentUsagePlan}>{[usage.plan ? `Plan: ${usage.plan}` : undefined, credits].filter(Boolean).join(' · ')}</div>
      )}
      {!usage.available && <div className={styles.agentNote}>{usage.error ?? 'This account reports no plan usage.'}</div>}
      {usage.available && usage.error && <div className={styles.agentNote}>{usage.error}</div>}
      {usage.available && usage.windows.length === 0 && !usage.error && <div className={styles.agentNote}>No usage windows reported.</div>}
      {usage.windows.map((window, i) => {
        const percent = Math.max(0, Math.min(100, window.percent));
        const reset = formatReset(window.resetsAt);
        const label = window.scope ? `${window.label} · ${window.scope}` : window.label;
        return (
          <div key={`${label}-${i}`} className={styles.usageRow}>
            <div className={styles.usageHead}>
              <span>{label}</span>
              <span>{Math.round(window.percent)}%{reset ? ` · resets ${reset}` : ''}</span>
            </div>
            <div className={styles.usageTrack} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
              <div className={`${styles.usageFill} ${styles[`usage_${severityOf(window)}`]}`} style={{ width: `${percent}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
};

const AgentConnectionStatus: React.FC<Props> = ({ connectionId, provider }) => {
  const [auth, setAuth] = useState<AgentAuthStatus | null>(null);
  const [usage, setUsage] = useState<AgentUsage | null>(null);
  const [login, setLogin] = useState<AgentLogin | null>(null);
  const [loading, setLoading] = useState<'status' | 'usage' | 'login' | null>('status');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  const usageLoaded = useRef(false);

  const load = useCallback(async (withUsage: boolean) => {
    setLoading(withUsage ? 'usage' : 'status');
    setError('');
    try {
      const report = await getAgentStatus(connectionId, { usage: withUsage });
      if (!alive.current) return;
      setAuth(report.auth);
      if (report.usage) {
        usageLoaded.current = true;
        setUsage(report.usage);
      }
      // A sign-in already under way for this CLI, when the server reports one.
      if (report.login) setLogin((current) => (current && current.state === 'waiting' ? current : report.login!));
    } catch (err) {
      if (alive.current) setError(errorText(err));
    } finally {
      if (alive.current) setLoading(null);
    }
  }, [connectionId]);

  useEffect(() => {
    alive.current = true;
    void load(false);
    return () => { alive.current = false; };
  }, [load]);

  // While a sign-in waits, ask every 2 s; when it ends, read the status again.
  const waitingId = login?.state === 'waiting' ? login.id : undefined;
  useEffect(() => {
    if (!waitingId) return;
    let failures = 0;
    let stopped = false;
    const timer = setInterval(() => {
      getAgentLogin(connectionId, waitingId)
        .then((next) => {
          if (stopped || !alive.current) return;
          failures = 0;
          setLogin(next);
          if (next.state !== 'waiting') void load(usageLoaded.current);
        })
        .catch((err: unknown) => {
          if (stopped || !alive.current) return;
          failures += 1;
          if (failures < LOGIN_POLL_FAILURES) return;
          setLogin((current) => (current ? { ...current, state: 'failed', error: `Lost track of the sign-in: ${errorText(err)}` } : current));
          void load(usageLoaded.current);
        });
    }, LOGIN_POLL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [waitingId, connectionId, load]);

  const signIn = async () => {
    setLoading('login');
    setError('');
    setCopied(false);
    try {
      const started = await startAgentLogin(connectionId);
      if (alive.current) setLogin(started);
    } catch (err) {
      if (alive.current) setError(errorText(err));
    } finally {
      if (alive.current) setLoading(null);
    }
  };

  const cancel = async () => {
    if (!login) return;
    try {
      const ended = await cancelAgentLogin(connectionId, login.id);
      if (alive.current) setLogin(ended);
    } catch (err) {
      if (alive.current) setError(errorText(err));
    }
    void load(usageLoaded.current);
  };

  const copyCode = async () => {
    if (!login?.code) return;
    try {
      await navigator.clipboard.writeText(login.code);
      setCopied(true);
    } catch {
      setError('Could not copy the code. Select it and copy it by hand.');
    }
  };

  const waiting = login?.state === 'waiting';
  const detail = auth ? authDetail(auth) : undefined;
  const name = agentName(provider);
  const canSignIn = agentSignsInHere(provider);

  return (
    <div className={styles.agentStatus} data-testid="agent-status">
      <div className={styles.agentLine}>
        <span
          className={`${styles.agentAuth} ${auth ? (auth.authenticated ? styles.agentAuthOk : styles.agentAuthBad) : ''}`}
          title={auth ? authTitle(auth) : undefined}
        >
          {auth ? authLine(auth) : loading === 'status' ? 'Checking sign-in…' : 'Sign-in state unknown'}
        </span>
        <span className={styles.agentButtons}>
          <button type="button" className={styles.agentButton} onClick={() => void load(usageLoaded.current)} disabled={loading !== null} title="Read the sign-in state again, and the usage if it is shown">
            {loading === 'status' ? 'Refreshing…' : 'Refresh'}
          </button>
          {canSignIn && (
            <button type="button" className={styles.agentButton} onClick={() => void signIn()} disabled={loading === 'login' || waiting} title={`Sign the ${name} CLI in, or sign in again with another account`}>
              {loading === 'login' ? 'Starting…' : 'Sign in'}
            </button>
          )}
          {agentReportsUsage(provider) && (
            <button type="button" className={styles.agentButton} onClick={() => void load(true)} disabled={loading !== null} title="Read the plan usage">
              {loading === 'usage' ? 'Loading…' : 'Usage'}
            </button>
          )}
        </span>
      </div>
      {detail && <div className={styles.agentNote}>{detail}</div>}
      {error && <div className={styles.agentError} role="alert">{error}</div>}

      {login && (
        <div className={styles.agentLogin} data-testid="agent-login">
          {waiting && (
            <>
              <div>
                {login.url ? (
                  <>
                    Open{' '}
                    <a href={login.url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick}>{login.url}</a>
                    {login.code ? ' and enter this code:' : ' to sign in.'}
                  </>
                ) : (
                  `Waiting for the ${name} CLI to start the sign-in…`
                )}
              </div>
              {login.code && (
                <div className={styles.agentCodeRow}>
                  <code className={styles.agentCode}>{login.code}</code>
                  <button type="button" className={styles.agentButton} onClick={() => void copyCode()}>{copied ? 'Copied' : 'Copy code'}</button>
                </div>
              )}
              {login.message && <div className={styles.agentNote}>{login.message}</div>}
              <div className={styles.agentCodeRow}>
                <span className={styles.agentNote}>Waiting for the sign-in to finish…</span>
                <button type="button" className={styles.agentButton} onClick={() => void cancel()}>Cancel</button>
              </div>
            </>
          )}
          {login.state === 'succeeded' && <div className={styles.agentAuthOk}>Signed in.</div>}
          {login.state === 'failed' && (
            <div className={styles.agentAuthBad}>Sign-in failed{login.error ? `: ${login.error}` : '.'}{login.message ? ` ${login.message}` : ''}</div>
          )}
          {login.state === 'cancelled' && <div className={styles.agentNote}>Sign-in cancelled.</div>}
        </div>
      )}

      {usage && <UsageView usage={usage} />}
    </div>
  );
};

export default AgentConnectionStatus;
