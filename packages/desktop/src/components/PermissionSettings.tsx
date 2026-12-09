import { defaultDecision, defaultSettings, RISK_DIMENSIONS, RISK_PRESETS, validatePack, type PermissionPack, type PermissionSettings as Settings, type PublicPermissionSettings } from '@syndatis-agent/permissions';
import React, { useEffect, useState } from 'react';

import { getPermissionAssistantDraft, getPermissionSettings, savePermissionSettings, startPermissionAssistant } from '../lib/api';

import AgentSessionView from './AgentSessionView';
import styles from './Permissions.module.css';

function editable(settings: PublicPermissionSettings): Settings {
  const { hasApiKey: _hasApiKey, ...decision } = settings.decision;
  return { ...settings, decision };
}

export default function PermissionSettings({ onClose }: { onClose?: () => void }) {
  const [settings, setSettings] = useState<Settings>();
  const [packText, setPackText] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [assistant, setAssistant] = useState<string>();
  useEffect(() => {
    let active = true;
    void getPermissionSettings().then(value => {
      if (!active) return;
      setSettings(editable(value)); setHasKey(value.decision.hasApiKey);
      setPackText(JSON.stringify(value.packs.find(p => p.id === value.activePackId), null, 2));
    }).catch(err => {
      if (!active) return;
      const defaults = defaultSettings();
      setSettings(defaults); setPackText(JSON.stringify(defaults.packs[0], null, 2));
      setError(`Could not load saved permissions: ${err instanceof Error ? err.message : String(err)}. Review the defaults before replacing them.`);
    });
    return () => { active = false; };
  }, []);
  const update = (change: Partial<Settings>) => { setSettings(s => s ? { ...s, ...change } : s); setReviewed(false); setStatus(''); };
  const draft = (): PermissionPack => validatePack(JSON.parse(packText));
  const save = async () => {
    if (!settings || !reviewed || busy) return;
    setBusy(true); setError(''); setStatus('');
    try {
      const pack = draft();
      const packs = settings.packs.filter(p => p.id !== settings.activePackId && p.id !== pack.id);
      packs.push(pack);
      const result = await savePermissionSettings({ ...settings, packs, activePackId: pack.id });
      setSettings(editable(result)); setHasKey(result.decision.hasApiKey); setReviewed(false);
      setStatus('Saved. Native chats use these settings for their next tool call.');
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  const assist = async () => {
    setBusy(true); setError('');
    try { const result = await startPermissionAssistant(draft()); setAssistant(result.id); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  const importDraft = async () => {
    if (!assistant) return;
    setBusy(true); setError('');
    try {
      const { pack } = await getPermissionAssistantDraft(assistant);
      setPackText(JSON.stringify(pack, null, 2)); setReviewed(false);
      setStatus('Draft imported for review. It has not been saved or applied.');
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  if (!settings) return <div role="status">Loading permission settings…</div>;
  return <div className={styles.settings}>
    <h2>Native chat permissions</h2>
    <p>Rules apply to native chats and the native tool calls they delegate. Unmatched calls are allowed. A matching deny always wins; a matching ask rule (effect <code>ask</code>) waits for you to allow the call once. Claude Code and Codex use their own permission systems; Antigravity and Mistral Agents ask for approval in the conversation.</p>
    <label className={styles.field}>Mode
      <select aria-label="Permission mode" value={settings.mode} onChange={e => update({ mode: e.target.value as Settings['mode'] })}>
        <option value="rules">Rule-based only</option><option value="rules-and-decision">Rule-based + decision model</option>
      </select>
    </label>
    <section>
      <h3>Permission pack</h3>
      <label className={styles.field}>Active pack
        <select aria-label="Active permission pack" value={settings.activePackId} onChange={e => {
          update({ activePackId: e.target.value }); setPackText(JSON.stringify(settings.packs.find(p => p.id === e.target.value), null, 2));
        }}>{settings.packs.map(pack => <option key={pack.id} value={pack.id}>{pack.name}</option>)}</select>
      </label>
      <div className={styles.actions}>
        <button onClick={() => {
          try {
            const source = draft(); const id = 'custom-' + Date.now(); const pack = { ...source, id, name: source.name + ' copy' };
            update({ packs: [...settings.packs, pack], activePackId: id }); setPackText(JSON.stringify(pack, null, 2));
          } catch (err) { setError(String(err)); }
        }}>Copy as new pack</button>
        <button disabled={settings.packs.length <= 1} onClick={() => {
          const packs = settings.packs.filter(p => p.id !== settings.activePackId);
          update({ packs, activePackId: packs[0].id }); setPackText(JSON.stringify(packs[0], null, 2));
        }}>Delete selected pack</button>
        <button disabled={busy} onClick={() => void assist()}>{assistant ? 'New permission assistant' : 'Permission assistant'}</button>
      </div>
      <p>Tool names and string arguments use whole-string patterns: <code>*</code> matches any text; <code>?</code> matches one character. Argument paths use dots, such as <code>input.command</code>. All argument patterns in a rule must match. Missing and non-string arguments do not match.</p>
      <p className={styles.warning}>These rules match tool calls; they do not sandbox a shell or interpret commands. Add rules for your MCP tools and any other tools that can perform the same actions.</p>
      <label className={styles.field}>Complete permission pack (JSON)
        <textarea aria-label="Permission pack JSON" spellCheck={false} value={packText} onChange={e => { setPackText(e.target.value); setReviewed(false); setStatus(''); }} />
      </label>
      {assistant && <div>
        <h3>Permission assistant</h3>
        <p>Discuss your permissions below. Ask for the complete final pack, then import it for review.</p>
        {/* Keyed: a new assistant is a new session, not more of the last one. */}
        <div className={styles.assistant}><AgentSessionView key={assistant} sessionId={assistant} /></div>
        <button disabled={busy} onClick={() => void importDraft()}>Import final pack for review</button>
      </div>}
    </section>
    <section>
      <h3>Decision review</h3>
      <p>When enabled, the reviewer receives each allowed tool call. If it asks for context, it also receives up to 12 recent user messages within a size limit. A failed or incomplete review requires your approval.</p>
      <div className={styles.grid}>
        <label className={styles.field}>API
          <select aria-label="Decision API" value={settings.decision.protocol} onChange={e => {
            const protocol = e.target.value as Settings['decision']['protocol'];
            update({ decision: { ...settings.decision, ...defaultDecision(protocol), apiKey: '' } }); setHasKey(false);
          }}><option value="openai-decisions">OpenAI Decisions</option><option value="systemone">SystemOne</option></select>
        </label>
        <label className={styles.field}>Base URL<input aria-label="Decision base URL" value={settings.decision.baseUrl} onChange={e => update({ decision: { ...settings.decision, baseUrl: e.target.value, apiKey: '' } })} /></label>
        <label className={styles.field}>Model<input aria-label="Decision model" value={settings.decision.model} onChange={e => update({ decision: { ...settings.decision, model: e.target.value } })} /></label>
        <label className={styles.field}>API key {hasKey ? '(configured; blank keeps it)' : '(or use the server environment)'}<input aria-label="Decision API key" type="password" autoComplete="new-password" value={settings.decision.apiKey ?? ''} onChange={e => update({ decision: { ...settings.decision, apiKey: e.target.value || undefined } })} /></label>
        <label className={styles.field}>Timeout (ms)<input aria-label="Decision timeout" type="number" min="1000" max="120000" value={settings.decision.timeoutMs} onChange={e => update({ decision: { ...settings.decision, timeoutMs: Number(e.target.value) } })} /></label>
      </div>
      <button onClick={() => { update({ decision: { ...settings.decision, apiKey: '' } }); setHasKey(false); }}>Remove saved API key</button>
      <label className={styles.field}>Threshold preset<select aria-label="Risk preset" defaultValue="" onChange={e => { if (e.target.value) update({ thresholds: { ...RISK_PRESETS[e.target.value as keyof typeof RISK_PRESETS] } }); e.target.value = ''; }}>
        <option value="">Choose preset…</option>{Object.keys(RISK_PRESETS).map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>
      <p>Scores run from 0 to 1. A score above its threshold requires approval. <code>needsMoreContext</code> triggers one review with user messages; if it stays above its threshold, the call requires approval.</p>
      <div className={styles.grid}>{[...RISK_DIMENSIONS, 'needsMoreContext' as const].map(key => <label key={key} className={styles.field}>{key}
        <input aria-label={key + ' threshold'} type="number" min="0" max="1" step="0.01" value={settings.thresholds[key]} onChange={e => update({ thresholds: { ...settings.thresholds, [key]: Number(e.target.value) } })} />
      </label>)}</div>
    </section>
    <p className={styles.warning}>Review the entire final permission set before saving. The model may have added unwanted permissions or left gaps. Nothing the assistant proposes is applied automatically.</p>
    <label className={styles.review}><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} />I reviewed the complete pack, what remains allowed, the mode and the risk thresholds.</label>
    {error && <p role="alert" className={styles.error}>{error}</p>}{status && <p role="status">{status}</p>}
    <div className={styles.actions}><button className={styles.primary} disabled={!reviewed || busy} onClick={() => void save()}>Save reviewed settings</button>{onClose && <button onClick={onClose}>Close</button>}</div>
  </div>;
}
